import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldNodeRunnerEvents,
  NODE_RUNNER_BACKLOG_MAX_ITEMS,
  NODE_RUNNER_ENTITY_MAX_ITEMS,
  NODE_RUNNER_JOB_MIN_ADVERSE,
  NODE_RUNNER_MIN_ADVERSE,
  NODE_RUNNER_MIN_DAYS,
  nodeRunnerBacklogItems,
  nodeRunnerJobKey,
  selectNodeRunnerCells,
} from '../src/core/improve/node-runner-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const NR = (o: Record<string, unknown>): string => J({ schema: 'phm-node-runner.v1', ...o });
const D = (day: string, hms = '10:00:00.000Z'): string => `${day}T${hms}`;

/** One runner finish row: the producer's contract fields. */
function finishRow(opts: {
  jobId?: string; node?: string; pack?: string; outcome?: string; ts?: string; event?: string;
}): string {
  return NR({
    ts: opts.ts ?? D('2026-01-01'),
    event: opts.event ?? 'finish',
    job: `${opts.jobId ?? 'ready:RQ-A:1'}:7`,
    jobId: opts.jobId ?? 'ready:RQ-A:1',
    ...(opts.node !== undefined ? { node: opts.node } : { node: 'node-a' }),
    ...(opts.pack !== undefined ? { pack: opts.pack } : { pack: 'shell-check' }),
    token: 7, leaderToken: 3,
    outcome: opts.outcome ?? 'succeeded',
    ...(opts.outcome === 'succeeded' ? { resultRef: 'node-results:x', outputBytes: 42 } : {}),
  });
}

/** `count` adverse finishes spread across `days` UTC days, as row strings. */
function adverseRows(count: number, days: string[], over: { node?: string; pack?: string; jobPrefix?: string; outcome?: 'fenced' | 'failed' } = {}): string[] {
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    const day = days[i % days.length]!;
    rows.push(finishRow({
      ts: D(day),
      outcome: over.outcome ?? (i % 2 === 0 ? 'fenced' : 'failed'),
      node: over.node ?? `node-${i % 2 === 0 ? 'a' : 'b'}`,
      pack: over.pack ?? (i % 3 === 0 ? 'omlx-chat' : 'shell-check'),
      jobId: `ready:${over.jobPrefix ?? 'RQ-ADV'}-${i + 1}:${i + 1}`,
    }));
  }
  return rows;
}

function adverseLedger(count: number, days: string[], over: Parameters<typeof adverseRows>[2] = {}): string {
  return adverseRows(count, days, over).join('\n') + '\n';
}

describe('nodeRunnerJobKey', () => {
  it('normalizes ready attempt ids to the logical job and keeps other ids', () => {
    expect(nodeRunnerJobKey('ready:RQ-FOO-1:3')).toBe('RQ-FOO-1');
    expect(nodeRunnerJobKey('ready:RQ-FOO-1:12')).toBe('RQ-FOO-1');
    expect(nodeRunnerJobKey('ready:RQ-FOO-1')).toBe('ready:RQ-FOO-1');
    expect(nodeRunnerJobKey('plain-job-id')).toBe('plain-job-id');
  });
});

describe('foldNodeRunnerEvents', () => {
  it('counts recognized finish rows and buckets adverse verdicts by UTC day and entity', () => {
    const text = [
      finishRow({ ts: D('2026-01-01'), outcome: 'fenced', node: 'node-a', pack: 'shell-check', jobId: 'ready:RQ-A:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'failed', node: 'node-a', pack: 'omlx-chat', jobId: 'ready:RQ-A:2' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'succeeded', node: 'node-b', pack: 'shell-check', jobId: 'ready:RQ-B:1' }),
      // Foreign schemas, non-finish events, off-vocabulary outcomes, bad stamps and malformed lines never count.
      J({ schema: 'other.v1', ts: D('2026-01-03'), event: 'finish', outcome: 'failed' }),
      finishRow({ ts: D('2026-01-03'), event: 'launch', outcome: 'failed' }),
      finishRow({ ts: D('2026-01-03'), outcome: 'exploded' }),
      finishRow({ ts: 'not-a-date', outcome: 'failed' }),
      '{not json',
      '',
    ].join('\n');
    const fold = foldNodeRunnerEvents(text);
    expect(fold.finishes).toBe(3);
    expect(fold.succeeded).toBe(1);
    expect(fold.adverse).toBe(2);
    expect(fold.fenced).toBe(1);
    expect(fold.failed).toBe(1);
    expect(fold.adverseDays).toEqual(['2026-01-01', '2026-01-02']);
    expect(fold.nodes).toEqual([
      { key: 'node-a', finishes: 2, fenced: 1, failed: 1, days: ['2026-01-01', '2026-01-02'] },
      { key: 'node-b', finishes: 1, fenced: 0, failed: 0, days: [] },
    ]);
    expect(fold.packs).toEqual([
      { key: 'omlx-chat', finishes: 1, fenced: 0, failed: 1, days: ['2026-01-02'] },
      { key: 'shell-check', finishes: 2, fenced: 1, failed: 0, days: ['2026-01-01'] },
    ]);
    expect(fold.jobs).toEqual([
      { key: 'RQ-A', finishes: 2, fenced: 1, failed: 1, days: ['2026-01-01', '2026-01-02'] },
      { key: 'RQ-B', finishes: 1, fenced: 0, failed: 0, days: [] },
    ]);
  });

  it('counts an adverse finish without usable entity fields toward the fleet totals only', () => {
    const fold = foldNodeRunnerEvents([
      NR({ ts: D('2026-01-01'), event: 'finish', job: 'x:1', jobId: 'ready:RQ-X:1', outcome: 'failed' }),
      // A malformed node/pack shape joins no entity cell but still counts.
      finishRow({ ts: D('2026-01-02'), outcome: 'fenced', node: 'bad node!', pack: 'bad pack!', jobId: 'ready:RQ-Y:1' }),
    ].join('\n'));
    expect(fold.finishes).toBe(2);
    expect(fold.adverse).toBe(2);
    expect(fold.nodes).toEqual([]);
    expect(fold.packs).toEqual([]);
    expect(fold.jobs.map((j) => j.key)).toEqual(['RQ-X', 'RQ-Y']);
  });
});

describe('selectNodeRunnerCells', () => {
  it('emits the fleet cell only at the fleet bars plus the material share', () => {
    // 3 adverse on 2 days, all finishes adverse: share 100%.
    const fold = foldNodeRunnerEvents(adverseLedger(NODE_RUNNER_MIN_ADVERSE, ['2026-01-01', '2026-01-02']));
    const cells = selectNodeRunnerCells(fold);
    const fleet = cells.filter((c) => c.kind === 'fleet');
    expect(fleet).toHaveLength(1);
    expect(fleet[0]).toMatchObject({ adverse: NODE_RUNNER_MIN_ADVERSE, finishes: NODE_RUNNER_MIN_ADVERSE, lowerBound: false });
    expect(fleet[0]!.days).toHaveLength(NODE_RUNNER_MIN_DAYS);
  });

  it('suppresses the fleet cell below the adverse, day or share bars', () => {
    const few = foldNodeRunnerEvents(adverseLedger(NODE_RUNNER_MIN_ADVERSE - 1, ['2026-01-01', '2026-01-02']));
    expect(selectNodeRunnerCells(few).filter((c) => c.kind === 'fleet')).toEqual([]);
    const oneDay = foldNodeRunnerEvents(adverseLedger(3, ['2026-01-01']));
    expect(selectNodeRunnerCells(oneDay).filter((c) => c.kind === 'fleet')).toEqual([]);
    // 3 adverse on 2 days but diluted under the share bar: 30 successes
    // leave 3/33 ≈ 9% of finishes, below the 10% material-share bar.
    const rows = [
      ...adverseRows(3, ['2026-01-01', '2026-01-02'], { jobPrefix: 'RQ-DILUTE' }),
      ...Array.from({ length: 30 }, (_, i) =>
        finishRow({ ts: D('2026-01-03'), outcome: 'succeeded', node: `ok-${i}`, pack: 'shell-check', jobId: `ready:RQ-OK-${i + 1}:1` })),
    ];
    const dilute = foldNodeRunnerEvents(rows.join('\n'));
    expect(dilute.adverse).toBe(3);
    expect(dilute.finishes).toBe(33);
    expect(selectNodeRunnerCells(dilute).filter((c) => c.kind === 'fleet')).toEqual([]);
  });

  it('emits node and pack cells on their own recurrence and share bars', () => {
    // One node and one pack each going adverse twice on two days at 100% share,
    // spread so no single job recurs and the fleet share stays under the bar.
    const rows = [
      finishRow({ ts: D('2026-01-01'), outcome: 'fenced', node: 'flaky-1', pack: 'shell-check', jobId: 'ready:RQ-N1:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'failed', node: 'flaky-1', pack: 'omlx-chat', jobId: 'ready:RQ-N2:1' }),
      finishRow({ ts: D('2026-01-01'), outcome: 'failed', node: 'ok-1', pack: 'omlx-chat', jobId: 'ready:RQ-P1:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'fenced', node: 'ok-2', pack: 'omlx-chat', jobId: 'ready:RQ-P2:1' }),
      // Diluting successes keep the fleet share under 10% (4/44 ≈ 9%).
      ...Array.from({ length: 40 }, (_, i) =>
        finishRow({ ts: D('2026-01-03'), outcome: 'succeeded', node: `ok-${i}`, pack: 'shell-check', jobId: `ready:RQ-OK-${i + 1}:1` })),
    ];
    const fold = foldNodeRunnerEvents(rows.join('\n'));
    const cells = selectNodeRunnerCells(fold);
    expect(cells.filter((c) => c.kind === 'fleet')).toEqual([]);
    const node = cells.find((c) => c.kind === 'node');
    expect(node).toMatchObject({ key: 'flaky-1', adverse: 2, finishes: 2 });
    expect(node!.days).toEqual(['2026-01-01', '2026-01-02']);
    const pack = cells.find((c) => c.kind === 'pack');
    expect(pack).toMatchObject({ key: 'omlx-chat', adverse: 3, finishes: 3 });
    // No job recurs: each jobId went adverse at most once.
    expect(cells.filter((c) => c.kind === 'job')).toEqual([]);
  });

  it('suppresses an entity cell below its share bar even at the recurrence bars', () => {
    // flaky-1 goes adverse twice on two days but only 2 of 12 finishes — 17% < 20%.
    const rows = [
      finishRow({ ts: D('2026-01-01'), outcome: 'fenced', node: 'flaky-1', pack: 'shell-check', jobId: 'ready:RQ-F1:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'failed', node: 'flaky-1', pack: 'shell-check', jobId: 'ready:RQ-F2:1' }),
      ...Array.from({ length: 10 }, (_, i) =>
        finishRow({ ts: D('2026-01-03'), outcome: 'succeeded', node: 'flaky-1', pack: 'shell-check', jobId: `ready:RQ-S-${i + 1}:1` })),
    ];
    const fold = foldNodeRunnerEvents(rows.join('\n'));
    const cells = selectNodeRunnerCells(fold);
    expect(cells.filter((c) => c.kind === 'node')).toEqual([]);
    // The job cells still stand on their own recurrence bars? No — each job went adverse once.
    expect(cells.filter((c) => c.kind === 'job')).toEqual([]);
  });

  it('emits a job cell on its own recurrence bars even when fleet and entity shares fail', () => {
    // One poison job adverse twice on two days; everything else succeeds.
    const rows = [
      finishRow({ ts: D('2026-01-01'), outcome: 'fenced', node: 'node-a', pack: 'shell-check', jobId: 'ready:RQ-POISON:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'failed', node: 'node-b', pack: 'omlx-chat', jobId: 'ready:RQ-POISON:2' }),
      ...Array.from({ length: 20 }, (_, i) =>
        finishRow({ ts: D('2026-01-03'), outcome: 'succeeded', node: `ok-${i}`, pack: 'shell-check', jobId: `ready:RQ-OK-${i + 1}:1` })),
    ];
    const fold = foldNodeRunnerEvents(rows.join('\n'));
    const cells = selectNodeRunnerCells(fold);
    expect(cells.filter((c) => c.kind === 'fleet')).toEqual([]);
    const job = cells.find((c) => c.kind === 'job');
    expect(job).toMatchObject({ key: 'RQ-POISON', adverse: NODE_RUNNER_JOB_MIN_ADVERSE });
    expect(job!.days).toEqual(['2026-01-01', '2026-01-02']);
  });
});

describe('nodeRunnerBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'node-runner-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, text?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (text !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), text);
    return dir;
  }

  it('emits the fleet item at the bars and validates it', async () => {
    const dir = await runsDir('runs-full', adverseLedger(3, ['2026-01-01', '2026-01-02']));
    const items = await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items.length).toBeGreaterThan(0);
    const item = items.find((i) => i.title === 'Node-runner pack executions keep fencing or failing')!;
    expect(item).toBeDefined();
    expect(item.id).toMatch(/^fleet-noderunner-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'node-runner' });
    for (const s of [
      'fenced', 'failed', '2026-01-01', '2026-01-02', 'adverse finish', '100%',
      'runner.ts', 'drive/nodes', 'no-change',
    ]) expect(item.prompt).toContain(s);
  });

  it('emits node, pack and job items for recurring cells and dedupes ids across refreshes', async () => {
    const rows = [
      // flaky-1 node: 2 adverse on 2 days at 100% share.
      finishRow({ ts: D('2026-01-01'), outcome: 'fenced', node: 'flaky-1', pack: 'shell-check', jobId: 'ready:RQ-N1:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'failed', node: 'flaky-1', pack: 'shell-check', jobId: 'ready:RQ-N2:1' }),
      // omlx-chat pack: 2 adverse on 2 days at 100% share (different nodes/jobs).
      finishRow({ ts: D('2026-01-01'), outcome: 'failed', node: 'node-x', pack: 'omlx-chat', jobId: 'ready:RQ-P1:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'fenced', node: 'node-y', pack: 'omlx-chat', jobId: 'ready:RQ-P2:1' }),
      // RQ-POISON job: 2 adverse on 2 days.
      finishRow({ ts: D('2026-01-01'), outcome: 'failed', node: 'node-z', pack: 'shell-check', jobId: 'ready:RQ-POISON:1' }),
      finishRow({ ts: D('2026-01-02'), outcome: 'fenced', node: 'node-w', pack: 'omlx-chat', jobId: 'ready:RQ-POISON:2' }),
      // Diluting successes keep fleet share under the bar and give entities denominators.
      ...Array.from({ length: 30 }, (_, i) =>
        finishRow({ ts: D('2026-01-03'), outcome: 'succeeded', node: `ok-${i}`, pack: 'shell-check', jobId: `ready:RQ-OK-${i + 1}:1` })),
    ];
    const dir = await runsDir('runs-cells', rows.join('\n') + '\n');
    const items = await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    const node = items.find((i) => i.title.includes('flaky-1'));
    const pack = items.find((i) => i.title.includes('omlx-chat'));
    const job = items.find((i) => i.title.includes('RQ-POISON'));
    expect(node).toBeDefined();
    expect(node!.prompt).toContain('flaky-1');
    expect(node!.prompt).toContain('node stabilized');
    expect(pack).toBeDefined();
    expect(pack!.prompt).toContain('pack was fixed or retired');
    expect(job).toBeDefined();
    expect(job!.prompt).toContain('RQ-POISON');
    expect(job!.prompt).toContain('poison');
    const again = await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it('emits nothing below the bars, for a quiet ledger, or for another repository', async () => {
    const few = await runsDir('runs-few', adverseLedger(2, ['2026-01-01', '2026-01-02']));
    expect(await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: few })).toEqual([]);
    const oneDay = await runsDir('runs-one-day', adverseLedger(4, ['2026-01-01']));
    expect(await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: oneDay })).toEqual([]);
    // Succeeded only: no adverse evidence at all.
    const clean = await runsDir('runs-clean', finishRow({ outcome: 'succeeded' }));
    expect(await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: clean })).toEqual([]);
    expect(await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such') })).toEqual([]);

    const dir = await runsDir('runs-repo', adverseLedger(3, ['2026-01-01', '2026-01-02']));
    expect(await nodeRunnerBacklogItems({ repo: 'ashlrai/other', runsDir: dir })).toEqual([]);
    expect(await nodeRunnerBacklogItems({ repo: 'another-owner/phantom', runsDir: dir })).toEqual([]);
    // Case-insensitive fleet match: the same fixture's fleet and pack cells.
    expect(await nodeRunnerBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir })).toHaveLength(2);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc');
    const pad = 'x'.repeat(17 * 1024 * 1024);
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'), pad + '\n' + adverseLedger(3, ['2026-01-01', '2026-01-02']));
    const items = await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('honors the item limit and caps entity cells', async () => {
    // Several recurring jobs plus fleet churn.
    const rows: string[] = [];
    for (let j = 0; j < NODE_RUNNER_ENTITY_MAX_ITEMS + 2; j++) {
      for (const [day, outcome] of [['2026-01-01', 'fenced'], ['2026-01-02', 'failed']] as const) {
        rows.push(finishRow({ ts: D(day), outcome, node: `node-${j}`, pack: 'shell-check', jobId: `ready:RQ-J${j}:${day === '2026-01-01' ? '1' : '2'}` }));
      }
    }
    const dir = await runsDir('runs-jobs', rows.join('\n') + '\n');
    const items = await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items.length).toBeLessThanOrEqual(NODE_RUNNER_BACKLOG_MAX_ITEMS);
    const limited = await nodeRunnerBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it('appends node-runner items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), adverseLedger(3, ['2026-01-01', '2026-01-02']));
    const savedRuns = process.env.ASHLR_RUNS_DIR;
    process.env.ASHLR_RUNS_DIR = runs;
    try {
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-noderunner-'));
      expect(items.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(items.length);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-noderunner-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-noderunner-'))).toHaveLength(items.length);
    } finally {
      if (savedRuns === undefined) delete process.env.ASHLR_RUNS_DIR;
      else process.env.ASHLR_RUNS_DIR = savedRuns;
    }
  });
});
