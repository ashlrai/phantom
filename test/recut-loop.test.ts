/**
 * recut-loop.test.ts — the recut-loop tick's guards, caps and audit trail.
 * Every test runs against a temp runs dir and injected readers; nothing
 * touches the real home, the real fleet store, or the real gh.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MergeBacklogReadItem, MergeBacklogReadV1 } from '../src/core/fleet/merge-backlog-read.js';
import type { MergedFleetPr } from '../src/core/fleet/superseded-prs.js';
import { recutLoopTick, type RecutLoopDeps } from '../src/core/fleet/recut-loop.js';
import type { DirtyLandedPr } from '../src/core/fleet/dirty-landed-inspect.js';

// The tick takes an exact-private lock (acquireLocalStoreLockWithOutcome), and on native Windows each
// exact-private check is a cold powershell.exe. As in comms-bus-contains-filter and m21, Windows answers
// that process with the semantic harness; the production adapter still validates against on-disk facts.
vi.mock('../src/core/util/private-storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/util/private-storage.js')>();
  const { createSemanticPrivateStorageHarness, trustedWindowsSystemRootForTest } =
    await import('./helpers/semantic-private-storage.js');
  let semantic: ReturnType<typeof createSemanticPrivateStorageHarness> | undefined;
  const harness = () => semantic ??= createSemanticPrivateStorageHarness({
    systemRoot: trustedWindowsSystemRootForTest(),
  });
  const modeled = (runner: unknown) => process.platform === 'win32' && runner === undefined;
  return {
    ...actual,
    assurePrivateStoragePath: (...args: Parameters<typeof actual.assurePrivateStoragePath>) =>
      modeled(args[3]?.runner)
        ? actual.assurePrivateStoragePath(args[0], args[1], args[2], { ...args[3], runner: harness().runner })
        : actual.assurePrivateStoragePath(...args),
    assurePrivateStoragePaths: (...args: Parameters<typeof actual.assurePrivateStoragePaths>) =>
      modeled(args[1]?.runner)
        ? actual.assurePrivateStoragePaths(args[0], { ...args[1], runner: harness().runner })
        : actual.assurePrivateStoragePaths(...args),
  };
});

const NOW = Date.parse('2026-11-01T00:10:00.000Z');
const HEAD_SHA = '0123abcd'.repeat(5);
const HEADER = '#job repo=phantom lane=codex-personal tier=mid';

let runsDir: string;
let dropDir: string;
const prevOrchOff = process.env.ORCH_OFF;

beforeEach(() => {
  runsDir = mkdtempSync(join(process.env['HOME']!, 'recut-loop-test-'));
  dropDir = join(runsDir, 'leader', 'drop', 'claude');
  delete process.env.ORCH_OFF;
});

afterEach(() => {
  if (prevOrchOff === undefined) delete process.env.ORCH_OFF;
  else process.env.ORCH_OFF = prevOrchOff;
  rmSync(runsDir, { recursive: true, force: true });
});

const item = (number: number, over: Partial<MergeBacklogReadItem> = {}): MergeBacklogReadItem => ({
  number,
  title: `bridge: RQ-PHX-RECUTJOB${number}`,
  headRef: `fleet/rq-phx-recutjob${number}`,
  updatedAt: '2026-11-01T00:00:00.000Z',
  mergeStateStatus: 'DIRTY',
  isDraft: false,
  job: `RQ-PHX-RECUTJOB${number}`,
  classification: { class: 'conflicted', work: 'refix', reason: 'merge-conflict' },
  suggestedAction: 'recut',
  ...over,
});

const backlog = (items: MergeBacklogReadItem[], source: MergeBacklogReadV1['source'] = 'ok'): MergeBacklogReadV1 => ({
  v: 1,
  repo: 'ashlrai/phantom',
  generatedAt: new Date(NOW).toISOString(),
  source,
  items,
  counts: {
    mergeState: { DIRTY: items.length },
    actions: { merge: 0, recut: items.length, refresh: 0, wait: 0, none: 0 },
  },
});

const deps = (items: MergeBacklogReadItem[], over: Partial<RecutLoopDeps> = {}): RecutLoopDeps => ({
  runsDir,
  readBacklog: async () => backlog(items),
  readMerged: async () => [],
  readHeadSha: async () => HEAD_SHA,
  readLanded: async () => null,
  readUnionSafe: async () => false,
  now: () => NOW,
  ...over,
});

const ledgerPath = () => join(runsDir, 'queue', 'recut-loop.jsonl');
const ledgerLines = (): Record<string, unknown>[] =>
  readFileSync(ledgerPath(), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
const prompt = (name: string, body: string): void => {
  mkdirSync(join(runsDir, 'queue', 'prompts'), { recursive: true });
  writeFileSync(join(runsDir, 'queue', 'prompts', name), body);
};

describe('recutLoopTick', () => {
  it('writes one drop job for a DIRTY fleet PR with no recut yet', async () => {
    const result = await recutLoopTick(deps([item(15)]));

    expect(result.outcome).toBe('wrote');
    expect(result.written).toEqual([{ pr: 15, id: 'RECUT15L1', file: join(dropDir, 'RQ-PHX-RECUT15L1.md') }]);
    expect(result.skipped).toEqual([]);

    const files = readdirSync(dropDir);
    expect(files).toEqual(['RQ-PHX-RECUT15L1.md']);
    const body = readFileSync(join(dropDir, 'RQ-PHX-RECUT15L1.md'), 'utf8');
    expect(body.split('\n')[0]).toBe(HEADER);
    expect(body).toContain('PR #15');
    expect(body).toContain('pull/15/head');
    expect(body).toContain(HEAD_SHA);

    const ledger = ledgerLines();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ pr: 15, id: 'RECUT15L1', headSha: HEAD_SHA });
  });

  it('writes nothing on a second tick — the ledger dedupes within 24 h', async () => {
    const first = await recutLoopTick(deps([item(15)]));
    expect(first.outcome).toBe('wrote');

    const second = await recutLoopTick(deps([item(15)]));
    expect(second.outcome).toBe('nothing');
    expect(second.written).toEqual([]);
    expect(second.skipped).toEqual([{ pr: 15, reason: 'recent' }]);
    expect(readdirSync(dropDir)).toEqual(['RQ-PHX-RECUT15L1.md']);
    expect(ledgerLines()).toHaveLength(1);
  });

  it('skips a PR a merged job already recut — superseded', async () => {
    const merged: MergedFleetPr[] = [{ number: 900, title: 'bridge(RQ-PHX-MERGED1): RQ-PHX-MERGED1 landed (#900)' }];
    prompt('RQ-PHX-MERGED1.md', 'Recut the observed conflict in ashlrai/phantom PR #15 against a fresh origin/master.');

    const result = await recutLoopTick(deps([item(15)], { readMerged: async () => merged }));

    expect(result.outcome).toBe('nothing');
    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual([{ pr: 15, reason: 'superseded' }]);
    expect(existsSync(dropDir)).toBe(false);
    expect(existsSync(ledgerPath())).toBe(false);
  });

  it('skips a PR an in-flight prompt already names — in-flight', async () => {
    writeFileSync(join(runsDir, 'RQ-PHX-INFLIGHT1.prompt'), `already recutting\ngit fetch origin pull/15/head\n`);

    const result = await recutLoopTick(deps([item(15)]));

    expect(result.outcome).toBe('nothing');
    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual([{ pr: 15, reason: 'in-flight' }]);
    expect(existsSync(dropDir)).toBe(false);
  });

  it('in-flight detection also covers a drop file another producer left', async () => {
    mkdirSync(dropDir, { recursive: true });
    writeFileSync(join(dropDir, 'RQ-PHX-OTHER1.md'), `${HEADER}\n\n- \`git fetch origin pull/15/head\`\n`);

    const result = await recutLoopTick(deps([item(15)]));

    expect(result.outcome).toBe('nothing');
    expect(result.skipped).toEqual([{ pr: 15, reason: 'in-flight' }]);
    expect(readdirSync(dropDir)).toEqual(['RQ-PHX-OTHER1.md']);
  });

  it('caps at two writes per tick — the third candidate is capped', async () => {
    const result = await recutLoopTick(deps([item(15), item(16), item(17)]));

    expect(result.outcome).toBe('capped');
    expect(result.written.map((row) => row.pr)).toEqual([15, 16]);
    expect(result.skipped).toEqual([{ pr: 17, reason: 'capped' }]);
    expect(readdirSync(dropDir).sort()).toEqual(['RQ-PHX-RECUT15L1.md', 'RQ-PHX-RECUT16L1.md']);
    expect(ledgerLines()).toHaveLength(2);
  });

  it('caps at six writes in a rolling hour counted from the ledger', async () => {
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    const old = Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({ at: new Date(NOW - 30 * 60 * 1000).toISOString(), pr: 90 + i, id: `RECUT${90 + i}L1`, headSha: HEAD_SHA, file: '/x' }));
    writeFileSync(ledgerPath(), `${old.join('\n')}\n`);

    const result = await recutLoopTick(deps([item(15), item(16)]));

    expect(result.outcome).toBe('capped');
    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual([{ pr: 15, reason: 'capped' }, { pr: 16, reason: 'capped' }]);
    expect(existsSync(dropDir)).toBe(false);
  });

  it('the off switch file returns off and writes nothing', async () => {
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'recut-loop.off'), 'off\n');

    const result = await recutLoopTick(deps([item(15)]));

    expect(result.outcome).toBe('off');
    expect(result.written).toEqual([]);
    expect(existsSync(dropDir)).toBe(false);
    expect(existsSync(ledgerPath())).toBe(false);
  });

  it('the ORCH_OFF env var returns off and writes nothing', async () => {
    process.env.ORCH_OFF = '1';

    const result = await recutLoopTick(deps([item(15)]));

    expect(result.outcome).toBe('off');
    expect(result.written).toEqual([]);
    expect(existsSync(dropDir)).toBe(false);
  });

  it('a gh-failed backlog read returns read-failed and writes nothing', async () => {
    const result = await recutLoopTick(deps([item(15)], { readBacklog: async () => backlog([], 'gh-failed') }));

    expect(result.outcome).toBe('read-failed');
    expect(result.written).toEqual([]);
    expect(existsSync(dropDir)).toBe(false);
  });

  it('ignores candidates that are not recut actions or not bridge PRs', async () => {
    const items = [
      item(15, { suggestedAction: 'merge' }),
      item(16, { title: 'feat: ordinary PR title' }),
      item(17, { title: 'bridge: RQ-PHX-NOJOB1', suggestedAction: 'wait' }),
    ];

    const result = await recutLoopTick(deps(items));

    expect(result.outcome).toBe('nothing');
    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(existsSync(dropDir)).toBe(false);
  });

  it('recuts conflicting agent PRs from every bridge job family, not only RQ-PHX', async () => {
    const items = [
      item(18, { title: 'bridge: RQ-CL-DOCS-1795103686', job: null }),
      item(19, { title: 'bridge: RQ-DVL-FLEET-1795098583', job: null }),
    ];

    const result = await recutLoopTick(deps(items));

    expect(result.outcome).toBe('wrote');
    expect(result.written.map((row) => row.pr).sort()).toEqual([18, 19]);
  });

  it('skips a candidate whose head sha cannot be observed', async () => {
    const result = await recutLoopTick(deps([item(15)], { readHeadSha: async () => null }));

    expect(result.outcome).toBe('nothing');
    expect(result.skipped).toEqual([{ pr: 15, reason: 'no-head' }]);
    expect(existsSync(dropDir)).toBe(false);
  });

  it('bumps the id when the drop file name is already taken', async () => {
    // No pull/<N>/head in this body, so the in-flight scan does not fire —
    // only the name collision forces RECUT15L2.
    mkdirSync(dropDir, { recursive: true });
    writeFileSync(join(dropDir, 'RQ-PHX-RECUT15L1.md'), `${HEADER}\n\ntaken\n`);

    const result = await recutLoopTick(deps([item(15)]));

    expect(result.outcome).toBe('wrote');
    expect(result.written).toEqual([{ pr: 15, id: 'RECUT15L2', file: join(dropDir, 'RQ-PHX-RECUT15L2.md') }]);
    expect(readdirSync(dropDir).sort()).toEqual(['RQ-PHX-RECUT15L1.md', 'RQ-PHX-RECUT15L2.md']);
  });

  describe('empty-yield suppression', () => {
    const hoursAgo = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
    const metrics = (rows: Record<string, unknown>[]): void => {
      mkdirSync(join(runsDir, 'metrics'), { recursive: true });
      writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    };
    const ledger = (rows: Record<string, unknown>[]): void => {
      // Each historical-ledger scenario starts without a publication reservation.
      rmSync(join(runsDir, 'queue', 'recut-loop-leases.jsonl'), { force: true });
      mkdirSync(join(runsDir, 'queue'), { recursive: true });
      writeFileSync(ledgerPath(), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    };
    const attempt = (pr: number, id: string, headSha: string, at: string): Record<string, unknown> =>
      ({ at, pr, id, headSha, file: `/drop/RQ-PHX-${id}.md` });
    const emptyFinish = (id: string, at: string): Record<string, unknown> =>
      ({ event: 'finish', job: `RQ-PHX-${id}`, empty: true, ts: at });
    const landed = { readLanded: async () => 'needs-recut' as const };

    it.each(['unchanged', 'landed', 'base-moved', 'legacy', 'head-moved', 'unknown'] as const)(
      'uses fresh inspection before suppressing repeated attempts: %s', async state => {
        const baseSha = 'b'.repeat(40);
        ledger(['RECUT15L1', 'RECUT15L2'].map((id, i) => ({
          ...attempt(15, id, HEAD_SHA, hoursAgo(50 - i * 20)),
          ...(state === 'legacy' ? {} : { baseSha }),
        })));
        metrics([emptyFinish('RECUT15L1', hoursAgo(49)), emptyFinish('RECUT15L2', hoursAgo(29))]);
        const remainingPaths = Array.from({ length: 22 }, (_, i) => `src/conflict-${i}.ts`);
        const inspection: DirtyLandedPr = {
          number: 15, title: item(15).title, head: HEAD_SHA, base: 'master',
          baseSha: state === 'base-moved' ? 'c'.repeat(40) : baseSha,
          class: state === 'landed' ? 'landed' : 'needs-recut',
          changedPaths: remainingPaths, landedPaths: [], remainingPaths,
          ...(state === 'head-moved' ? { reason: 'head-moved', class: 'unknown' as const } : {}),
          ...(state === 'unknown' ? { class: 'unknown' as const, remainingPaths: [] } : {}),
        };
        const d = deps([item(15)], { readLanded: async () => inspection,
          readUnionSafe: async () => { throw new Error('preview unavailable'); } });
        const result = await recutLoopTick(d);
        if (state === 'base-moved' || state === 'legacy') {
          expect(result.written).toHaveLength(1);
          expect(ledgerLines().at(-1)).toMatchObject({ headSha: HEAD_SHA, baseSha: inspection.baseSha });
          const body = readFileSync(result.written[0]!.file, 'utf8');
          expect(body).toContain('Do not merge, push, or publish');
          expect(body).toContain('Keep required merge-queue checks; never use an admin bypass');
        } else {
          const suppressed = state === 'unchanged' || state === 'unknown';
          const expected = { pr: 15, reason: suppressed ? 'empty-yield' : state,
            ...(suppressed ? { evidence: {
              headSha: HEAD_SHA, baseSha, remainingPaths: inspection.remainingPaths.slice(0, 20),
              remainingPathCount: state === 'unknown' ? null : 22,
            } } : {}) };
          expect(result.skipped).toEqual([expected]);
          expect((await recutLoopTick(d)).skipped).toEqual([expected]);
          expect(result.written).toEqual([]);
          expect(existsSync(dropDir)).toBe(false);
          expect(ledgerLines()).toHaveLength(2);
        }
      });

    it.each(['duplicate', 'older-outcome'] as const)('does not invent an empty streak from %s evidence', async state => {
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, state === 'duplicate' ? 'RECUT15L1' : 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      metrics([emptyFinish('RECUT15L1', hoursAgo(29)), emptyFinish('RECUT15L2', hoursAgo(31)),
        { event: 'finish', job: 'RQ-PHX-RECUT15L2', ts: hoursAgo(29) }]);
      expect((await recutLoopTick(deps([item(15)], landed))).written).toHaveLength(1);
    });

    it('suppresses a recut whose last two same-head attempts both finished empty', async () => {
      // Both attempts are older than the 24h 'recent' window — only the
      // outcome evidence keeps them from being re-cut.
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      metrics([emptyFinish('RECUT15L1', hoursAgo(49)), emptyFinish('RECUT15L2', hoursAgo(29))]);

      const result = await recutLoopTick(deps([item(15)], landed));

      expect(result.outcome).toBe('nothing');
      expect(result.written).toEqual([]);
      // The avoided-launch report: one suppressed candidate with its reason.
      expect(result.skipped).toEqual([{ pr: 15, reason: 'empty-yield', evidence: {
        headSha: HEAD_SHA, remainingPaths: [], remainingPathCount: null,
      } }]);
      expect(existsSync(dropDir)).toBe(false);
      expect(ledgerLines()).toHaveLength(2);   // suppression never mints evidence
    });

    it('writes when fewer than two trailing attempts are proven empty', async () => {
      ledger([attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(30))]);
      metrics([emptyFinish('RECUT15L1', hoursAgo(29))]);

      const result = await recutLoopTick(deps([item(15)], landed));

      expect(result.outcome).toBe('wrote');
      expect(result.written).toHaveLength(1);
    });

    it('a moved head is different work — the stale-head streak never binds', async () => {
      const oldHead = '9'.repeat(40);
      ledger([
        attempt(15, 'RECUT15L1', oldHead, hoursAgo(50)),
        attempt(15, 'RECUT15L2', oldHead, hoursAgo(30)),
      ]);
      metrics([emptyFinish('RECUT15L1', hoursAgo(49)), emptyFinish('RECUT15L2', hoursAgo(29))]);

      const result = await recutLoopTick(deps([item(15)], landed));

      expect(result.outcome).toBe('wrote');
      expect(result.written.map((row) => row.id)).toEqual(['RECUT15L1']);
    });

    it('a productive or merged outcome ends the streak', async () => {
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      metrics([
        emptyFinish('RECUT15L1', hoursAgo(49)),
        { event: 'finish', job: 'RQ-PHX-RECUT15L2', empty: false, ts: hoursAgo(29) },
      ]);
      const first = await recutLoopTick(deps([item(15)], landed));
      expect(first.outcome).toBe('wrote');

      rmSync(join(dropDir, 'RQ-PHX-RECUT15L1.md'));
      metrics([
        emptyFinish('RECUT15L1', hoursAgo(49)),
        emptyFinish('RECUT15L2', hoursAgo(29)),
        { event: 'outcome', job: 'RQ-PHX-RECUT15L2', state: 'MERGED', ts: hoursAgo(28) },
      ]);
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      const second = await recutLoopTick(deps([item(15)], landed));
      expect(second.outcome).toBe('wrote');
    });

    it('missing or stale outcome evidence fails open', async () => {
      // No metrics file at all: nothing can be proven empty.
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      const first = await recutLoopTick(deps([item(15)], landed));
      expect(first.outcome).toBe('wrote');
      rmSync(join(dropDir, 'RQ-PHX-RECUT15L1.md'));

      // Outcomes older than the 7-day evidence window are stale, not proof.
      const stale = hoursAgo(8 * 24);
      metrics([emptyFinish('RECUT15L1', stale), emptyFinish('RECUT15L2', stale)]);
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      const second = await recutLoopTick(deps([item(15)], landed));
      expect(second.outcome).toBe('wrote');
    });

    it('reports avoided launches alongside real writes on a mixed tick', async () => {
      ledger([
        attempt(15, 'RECUT15L1', HEAD_SHA, hoursAgo(50)),
        attempt(15, 'RECUT15L2', HEAD_SHA, hoursAgo(30)),
      ]);
      metrics([emptyFinish('RECUT15L1', hoursAgo(49)), emptyFinish('RECUT15L2', hoursAgo(29))]);

      const result = await recutLoopTick(deps([item(15), item(16), item(17)], landed));

      expect(result.outcome).toBe('wrote');
      expect(result.written.map((row) => row.pr)).toEqual([16, 17]);
      expect(result.skipped).toEqual([{ pr: 15, reason: 'empty-yield', evidence: {
        headSha: HEAD_SHA, remainingPaths: [], remainingPathCount: null,
      } }]);
      expect(ledgerLines()).toHaveLength(4);   // 2 old + 2 new writes
    });
  });
});
