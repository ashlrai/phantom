import { describe, expect, it } from 'vitest';
import { createCheckReader } from '../scripts/queuegen.mjs';
import { QUEUE_TIERS, QUEUE_TIER_SCOPE } from '../src/core/drive/queue-tier.js';
import type { JobOutcome } from '../src/core/queue/job-outcomes.js';
import { signedQueueRepos } from '../src/core/fleet/signed-queue-scope.js';
import { coveredPrNumbers, rebaseWorkState, type RebasePlanExistingJob } from '../src/core/fleet/rebase-plan.js';
import {
  runQueuegenCycle as cycle, firstErrorLine, errorFile, acceptanceCommand,
  securityPinnedPath, normalizeState, fixupLine, rebaseLine,
  QUEUEGEN_SECURITY_PIN, QUEUEGEN_PR_WINDOW_MS, QUEUEGEN_FRESHNESS_PERIOD_MS,
  type QueuegenCheck, type QueuegenEmission, type QueuegenIo, type QueuegenPr, type QueuegenState,
} from '../src/core/drive/queuegen.js';

const NOW = 1_700_000_000_000;
const sha = (seed: string) => seed.repeat(40).slice(0, 40);

const pr = (over: Partial<QueuegenPr>): QueuegenPr => ({
  number: 1,
  headRef: 'fleet/fix-broken',
  headSha: sha('a'),
  baseRef: 'main',
  baseSha: sha('b'),
  mergeState: 'UNSTABLE',
  inMergeQueue: false,
  author: 'ashlr-fleet[bot]',
  files: ['src/cli/first.ts', 'src/core/second.ts'],
  filesTruncated: false,
  ...over,
});

const check = (over: Partial<QueuegenCheck>): QueuegenCheck => ({
  id: 10,
  name: 'typecheck',
  status: 'completed',
  conclusion: 'failure',
  required: true,
  ...over,
});

interface Fake {
  io: QueuegenIo;
  calls: string[];
  lines: string[];
  state: () => QueuegenState | undefined;
  setNow: (now: number) => void;
}

function makeIo(options: {
  prs?: Map<string, QueuegenPr[]>;
  checks?: Map<string, QueuegenCheck[]>;
  logs?: Map<string, string>;
  conflicts?: Map<string, string[]>;
  hold?: Set<string>;
  queueIds?: Set<string>;
  activeFreshnessIds?: Set<string>;
  state?: unknown;
  checkLogError?: Set<string>;
  conflictError?: Set<string>;
  checksThrow?: Set<string>;
  listThrow?: Set<string>;
  holdThrows?: boolean;
  outcomes?: JobOutcome[];
  outcomesThrow?: boolean;
  now?: number;
}): Fake {
  const calls: string[] = [];
  const lines: string[] = [];
  let now = options.now ?? NOW;
  let state = options.state;
  const io: QueuegenIo = {
    listPullRequests: (repo) => {
      if (options.listThrow?.has(repo)) throw new Error('gh failed');
      return options.prs?.get(repo) ?? [];
    },
    checks: (repo, p) => {
      calls.push(`checks ${repo}#${p.number}`);
      if (options.checksThrow?.has(`${repo}#${p.number}`)) throw new Error('gh failed');
      return options.checks?.get(`${repo}#${p.number}`) ?? [];
    },
    checkLogTail: (repo, p, c) => {
      if (options.checkLogError?.has(`${repo}#${p.number}`)) throw new Error('gh failed');
      return options.logs?.get(`${repo}#${p.number}/${c.name}`) ?? '';
    },
    conflictFiles: (repo, p) => {
      calls.push(`merge-tree ${repo}#${p.number}`);
      if (options.conflictError?.has(`${repo}#${p.number}`)) throw new Error('merge failed');
      return options.conflicts?.get(`${repo}#${p.number}`) ?? [];
    },
    readQueueIds: () => new Set(options.queueIds ?? []),
    readActiveFreshnessIds: () => options.activeFreshnessIds ?? new Set(),
    readRebaseWork: () => ({ active: new Set(), failed: new Set() }),
    appendQueueLine: (line) => { lines.push(line); },
    readHoldList: () => {
      if (options.holdThrows) throw new Error('unreadable');
      return new Set(options.hold ?? []);
    },
    recentJobOutcomes: () => {
      if (options.outcomesThrow) throw new Error('ledger unreadable');
      return options.outcomes ?? [];
    },
    loadState: () => state,
    saveState: (s) => { state = s; },
    log: (line) => { calls.push(`log ${line}`); },
    now: () => now,
  };
  return {
    io, calls, lines,
    state: () => state as QueuegenState | undefined,
    setNow: (next) => { now = next; },
  };
}

function runQueuegenCycle(io: QueuegenIo, options: Parameters<typeof cycle>[1] = {}) {
  return cycle(io, { repos: ['ashlrai/phantom'], ...options });
}

const ONE = new Map([['ashlrai/phantom', [pr({})]]]);

it('queues both freshness checks from active signed scope without duplicating active work', () => {
  const repos = signedQueueRepos({ repos: [
    { nameWithOwner: 'AshlrAI/MorphKit', stage: 'merge' },
    { nameWithOwner: 'ashlrai/morphkit', stage: 'propose' },
    { nameWithOwner: 'ashlrai/binshield', stage: 'propose' },
    { nameWithOwner: 'outside/morphkit', stage: 'merge' },
  ] });
  expect(repos).toEqual(['ashlrai/binshield', 'ashlrai/morphkit']);
  expect(signedQueueRepos(null)).toEqual([]);
  const queueIds = new Set<string>();
  const activeFreshnessIds = new Set<string>();
  const fake = makeIo({ queueIds, activeFreshnessIds });
  const settings = { repos, freshness: true, cycleCap: 3 };
  expect(cycle(fake.io, settings)).toMatchObject({ emitted: 3, capped: true });
  const ids = () => fake.lines.map((line) => line.split(' ')[2]!);
  ids().forEach((id) => queueIds.add(id));
  expect(cycle(fake.io, settings)).toMatchObject({ emitted: 1, capped: false });
  ids().forEach((id) => queueIds.add(id));
  expect(cycle(fake.io, settings).emitted).toBe(0);
  expect(fake.lines.filter((line) => /repo=morphkit/u.test(line))).toHaveLength(2);
  expect(fake.lines.find((line) => line.includes('RQ-DOCS-FRESHNESS-morphkit'))).toContain('FRESHNESS: drift');
  expect(fake.lines.find((line) => line.includes('RQ-SITE-FRESHNESS-morphkit'))).toContain('FRESHNESS: unhealthy');
  activeFreshnessIds.add(ids()[0]!);
  fake.setNow(NOW + QUEUEGEN_FRESHNESS_PERIOD_MS);
  expect(cycle(fake.io, settings).emitted).toBe(3);
  expect(fake.lines.slice(4).some((line) => line.includes('RQ-DOCS-FRESHNESS-binshield-'))).toBe(false);
});

const oneOptions = (over: object) => ({ prs: ONE, repos: ['ashlrai/phantom'], ...over });
const failChecks = (name = 'typecheck') =>
  new Map([['ashlrai/phantom#1', [check({ name })]]]);
const errLog = (line: string, name = 'typecheck') =>
  new Map([[`ashlrai/phantom#1/${name}`, `noise before\n${line}\nnoise after`]]);

describe('queuegen branch rules', () => {
  const repo = 'ashlrai/phantom';
  const baseRef = 'release/next';
  const rulesPath = `repos/${repo}/rules/branches/release%2Fnext?per_page=100`;
  const runsPath = `repos/${repo}/commits/${sha('a')}/check-runs?filter=all&per_page=100`;
  const run = (id: number, name: string, conclusion = 'failure', appId = 1) => ({
    id, name, status: 'completed', conclusion, app: { id: appId },
  });
  const fixtures = (runs: ReturnType<typeof run>[], context = 'Merge Gate', integrationId?: number) => {
    const fake = makeIo({ prs: new Map([[repo, [pr({ baseRef })]]]) });
    const reads: string[] = [];
    fake.io.checks = createCheckReader((args: string[]) => {
      const [, path] = args;
      reads.push(path!);
      expect(args).toEqual(['api', path, '--paginate', '--slurp']);
      if (path === rulesPath) return JSON.stringify([[{ type: 'merge_queue' }], [{
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context, integration_id: integrationId }] },
      }]]);
      expect(path).toBe(runsPath);
      return JSON.stringify([{ check_runs: runs.slice(0, 1) }, { check_runs: runs.slice(1) }]);
    });
    return { ...fake, reads };
  };

  it.each(['Vercel', 'SonarCloud Code Analysis'])('does not emit or read logs for an advisory %s failure', (name) => {
    const fake = fixtures([run(1, name), run(2, 'Merge Gate', 'success')]);
    fake.io.checkLogTail = () => { throw new Error('unexpected log read'); };
    expect(runQueuegenCycle(fake.io)).toMatchObject({ emitted: 0, skipped: 0 });
    expect(fake.lines).toEqual([]);
    expect(fake.reads).toEqual([rulesPath, runsPath]);
  });

  it.each(['Merge Gate', 'CI Gate', 'Check (Linux)'])('emits one FIXUP with the first error for a required %s failure', (name) => {
    const fake = fixtures([run(1, 'Vercel'), run(2, name, 'success'), run(3, name), run(4, name, 'success', 2)], name, 1);
    const error = 'ERROR src/core/gate.ts:42: type mismatch';
    fake.io.checkLogTail = (_repo, _pr, failing) => {
      expect(failing.id).toBe(3);
      return `setup\n${error}\nERROR src/core/other.ts:7: later failure`;
    };
    expect(runQueuegenCycle(fake.io).emitted).toBe(1);
    expect(fake.lines).toHaveLength(1);
    expect(fake.lines[0]).toContain(`check="${name}"`);
    expect(fake.lines[0]).toContain(`err="${error}"`);
  });

  it('aborts when branch rules cannot be read', () => {
    const fake = makeIo({ prs: ONE });
    fake.io.checks = createCheckReader(() => { throw new Error('rules unavailable'); });
    expect(() => runQueuegenCycle(fake.io)).toThrow('rules unavailable');
    expect(fake.lines).toEqual([]);
  });

  it('reuses an empty rules result for PRs targeting the same branch', () => {
    const fake = makeIo({ prs: new Map([[repo, [pr({ baseRef }), pr({ baseRef, number: 2 })]]]) });
    const reads: string[] = [];
    fake.io.checks = createCheckReader(([, path]: string[]) => {
      reads.push(path!);
      return '[[]]';
    });
    expect(runQueuegenCycle(fake.io).emitted).toBe(0);
    expect(reads).toEqual([rulesPath]);
  });
});

describe('queuegen emitted line shape', () => {
  it('every FIXUP line carries pr, branch, check, error, file and acceptance', () => {
    const { lines, io } = makeIo(oneOptions({
      checks: failChecks('build-test'),
      logs: errLog('ERROR src/core/drive/x.ts:42: type mismatch', 'build-test'),
    }));
    const summary = runQueuegenCycle(io);
    expect(summary).toMatchObject({ emitted: 1, deduped: 0 });
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toMatch(/^- READY RQ-FIXUP-phantom-1-[0-9a-f]{7} \(P1, pool=any, tier=work, repo=phantom, after none, queuegen \d{2}:\d{2}, max-files=15, size<=200\): /);
    for (const fragment of [
      'FIXUP phantom#1', 'branch=fleet/fix-broken', `head=${sha('a').slice(0, 7)}`,
      'file=src/core/drive/x.ts', 'check="build-test"', 'acceptance="',
      'err="ERROR src/core/drive/x.ts:42: type mismatch"',
      'https://github.com/ashlrai/phantom/pull/1',
    ]) expect(line).toContain(fragment);
    // contract: file path, check name and acceptance command on every line
    expect(line).toMatch(/file=\S+\.\w+/);
    expect(line).toMatch(/check="[^"]+"/);
    expect(line).toMatch(/acceptance="[^"]+"/);
    expect(line.split('\n')).toHaveLength(1);
  });

  it('file comes from the error line; falls back to the first changed file', () => {
    const inError = makeIo(oneOptions({
      checks: failChecks(), logs: errLog('ERROR src/deep/other.ts(7,9): boom'),
    }));
    runQueuegenCycle(inError.io);
    expect(inError.lines[0]).toContain('file=src/deep/other.ts');

    const fallback = makeIo(oneOptions({
      checks: failChecks(), logs: errLog('FATAL cannot find module somewhere'),
    }));
    runQueuegenCycle(fallback.io);
    expect(fallback.lines[0]).toContain('file=src/cli/first.ts');
  });

  it('acceptance command is file-type aware', () => {
    expect(acceptanceCommand('src/x.test.ts')).toBe('npx vitest run src/x.test.ts');
    expect(acceptanceCommand('src/x.ts')).toBe('npm run typecheck');
    expect(acceptanceCommand('tools/x.py')).toBe('python3 -m py_compile tools/x.py');
    expect(acceptanceCommand('x.sh')).toBe('bash -n x.sh');
    expect(acceptanceCommand('README.md')).toBe('npm test');
  });

  it('picks the first failing REQUIRED check, skipping non-required failures', () => {
    const checks = new Map([['ashlrai/phantom#1', [
      check({ id: 1, name: 'linter-warn', required: false, conclusion: 'failure' }),
      check({ id: 2, name: 'typecheck', required: true, conclusion: 'failure' }),
      check({ id: 3, name: 'unit', required: true, conclusion: 'failure' }),
    ]]]);
    const { lines, io } = makeIo(oneOptions({
      checks, logs: errLog('ERROR src/x.ts:1: bad', 'typecheck'),
    }));
    runQueuegenCycle(io);
    expect(lines[0]).toContain('check="typecheck"');

    const onlyOptional = new Map([['ashlrai/phantom#1', [
      check({ name: 'optional', required: false, conclusion: 'failure' }),
      check({ name: 'required-green', required: true, conclusion: 'success' }),
    ]]]);
    const quiet = makeIo(oneOptions({ checks: onlyOptional }));
    expect(runQueuegenCycle(quiet.io).emitted).toBe(0);
    expect(quiet.lines).toHaveLength(0);
  });

  it('skips a PR with no resolvable file and no changed files', () => {
    const { io, lines } = makeIo(oneOptions({
      checks: failChecks(), logs: errLog('FATAL no paths anywhere'), prs: new Map([
        ['ashlrai/phantom', [pr({ files: [] })]],
      ]),
    }));
    expect(runQueuegenCycle(io).skipped).toBe(1);
    expect(lines).toHaveLength(0);
  });
});

describe('queuegen DIRTY -> REBASE', () => {
  it('emits a REBASE line listing merge-tree conflicts, never a generic FIXUP', () => {
    const { lines, io, calls } = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ mergeState: 'DIRTY' })]]]),
      conflicts: new Map([['ashlrai/phantom#1', ['src/a.ts', 'src/b.ts']]]),
    }));
    const summary = runQueuegenCycle(io);
    expect(summary.emitted).toBe(1);
    expect(calls).toContain('merge-tree ashlrai/phantom#1');
    expect(calls.filter((c) => c.startsWith('checks '))).toHaveLength(0);
    const line = lines[0]!;
    expect(line).toMatch(/^- READY RQ-REBASE-phantom-1-[0-9a-f]{7} /);
    expect(line).not.toContain('FIXUP');
    for (const fragment of [
      'REBASE phantom#1', 'branch=fleet/fix-broken', 'check="merge-tree"',
      `acceptance="git merge-tree --write-tree ${sha('b')} ${sha('a')}"`,
      'conflicts="src/a.ts, src/b.ts"', 'file=src/a.ts',
    ]) expect(line).toContain(fragment);
    expect(line).toMatch(/file=\S+\.\w+/);
    expect(line).toMatch(/check="[^"]+"/);
    expect(line).toMatch(/acceptance="[^"]+"/);
  });

  it('stamps a shared cluster= key on sibling REBASE lines and a distinct key on disjoint ones', () => {
    const prs = [
      pr({ number: 1, mergeState: 'DIRTY', files: ['src/a.ts'] }),
      pr({ number: 2, mergeState: 'DIRTY', headSha: sha('c'), files: ['src/a.ts', 'src/b.ts'] }),
      pr({ number: 3, mergeState: 'DIRTY', headSha: sha('d'), files: ['docs/z.md'] }),
    ];
    const { lines, io } = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', prs]]),
      conflicts: new Map([
        ['ashlrai/phantom#1', ['src/a.ts']],
        ['ashlrai/phantom#2', ['src/b.ts']],
        ['ashlrai/phantom#3', ['docs/z.md']],
      ]),
    }));
    expect(runQueuegenCycle(io).emitted).toBe(3);
    const key = (line: string) => /cluster=(clu-\d+)/.exec(line)?.[1];
    expect(key(lines[0]!)).toBe('clu-1');
    expect(key(lines[1]!)).toBe('clu-1');   // shares src/a.ts with #1
    expect(key(lines[2]!)).toBe('clu-3');   // disjoint file set: its own cluster
    expect(lines[0]).toMatch(/repo=phantom, cluster=clu-1, after none/);
  });

  it('clusters transitively through a clean sibling: same files, same key', () => {
    const prs = [
      pr({ number: 1, mergeState: 'DIRTY', files: ['src/a.ts'] }),
      pr({ number: 2, mergeState: 'UNSTABLE', headSha: sha('c'), files: ['src/a.ts', 'src/b.ts'] }),
      pr({ number: 3, mergeState: 'DIRTY', headSha: sha('d'), files: ['src/b.ts'] }),
    ];
    const { lines, io } = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', prs]]),
      conflicts: new Map([
        ['ashlrai/phantom#1', ['src/a.ts']],
        ['ashlrai/phantom#3', ['src/b.ts']],
      ]),
    }));
    // #2 emits nothing (no failing required check) but still bridges #1 and #3.
    expect(runQueuegenCycle(io).emitted).toBe(2);
    const key = (line: string) => /cluster=(clu-\d+)/.exec(line)?.[1];
    expect(key(lines[0]!)).toBe('clu-1');
    expect(key(lines[1]!)).toBe('clu-1');
  });

  it('skips DIRTY with empty conflicts and on merge-tree failure', () => {
    const clean = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ mergeState: 'DIRTY' })]]]),
      conflicts: new Map([['ashlrai/phantom#1', []]]),
    }));
    expect(runQueuegenCycle(clean.io).skipped).toBe(1);
    expect(clean.lines).toHaveLength(0);

    const failed = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ mergeState: 'DIRTY' })]]]),
      conflictError: new Set(['ashlrai/phantom#1']),
    }));
    expect(runQueuegenCycle(failed.io).skipped).toBe(1);
    expect(failed.lines).toHaveLength(0);
  });
});

describe('queuegen dedupe', () => {
  it.each(['FAILED', 'CANCELLED'])('keeps one active rebase per repository/PR and retries after %s', (terminal) => {
    const numbers = [1234, 3231, 3193];
    const repos = ['ashlrai/phantom', 'ashlrai/locus'];
    const jobs: RebasePlanExistingJob[] = [];
    const prs = new Map(repos.map(repo => [repo, numbers.map(number => pr({ number, mergeState: 'DIRTY' }))]));
    const fake = makeIo({ prs, conflicts: new Map(repos.flatMap(repo => numbers.map(n => [`${repo}#${n}`, ['a.ts']]))) });
    fake.io.readQueueIds = () => new Set(jobs.map(job => job.id!));
    fake.io.readRebaseWork = () => rebaseWorkState(jobs, repos);
    fake.io.appendQueueLine = line => jobs.push({ id: line.split(' ')[2]!, status: 'QUEUED', repo: /repo=([^, ]+)/.exec(line)![1], text: line });
    expect(runQueuegenCycle(fake.io, { repos }).emitted).toBe(6);
    // New heads, changed lanes/statuses and an expired cooldown cannot duplicate live work.
    for (const status of ['CLAIMED', 'RUNNING', 'WAITING', 'PUBLISHING', 'PR-OPEN']) {
      jobs.forEach(job => { job.status = status; });
      prs.forEach(rows => rows.forEach(row => { row.headSha = sha('c'); }));
      fake.setNow(NOW + QUEUEGEN_PR_WINDOW_MS + 1);
      expect(runQueuegenCycle(fake.io, { repos })).toMatchObject({ emitted: 0, deduped: 6 });
    }
    prs.forEach(rows => rows.forEach(row => { row.headSha = sha('a'); }));
    for (let retry = 1; retry <= 2; retry++) {
      jobs.forEach(job => { job.status = terminal; });
      expect(runQueuegenCycle(fake.io, { repos }).emitted).toBe(6);
      expect(jobs.slice(-6).every(job => job.id!.endsWith(`-retry${retry}`))).toBe(true);
      expect(runQueuegenCycle(fake.io, { repos }).emitted).toBe(0);
      for (const repo of repos) for (const n of numbers) {
        expect(jobs.filter(job => coveredPrNumbers([job], repo).has(n))).toHaveLength(1);
      }
    }
  });

  it('deduplicates repeated PR snapshots within one cycle even when their heads differ', () => {
    const fake = makeIo({ prs: new Map([['ashlrai/phantom', ['a', 'b'].map(head => pr({ mergeState: 'DIRTY', headSha: sha(head) }))]]), conflicts: new Map([['ashlrai/phantom#1', ['a.ts']]]) });
    expect(runQueuegenCycle(fake.io)).toMatchObject({ emitted: 1, deduped: 1 });
  });

  it('at most one line per PR per 24h, then emits again', () => {
    const fake = makeIo(oneOptions({ checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad') }));
    const { io, lines } = fake;
    expect(runQueuegenCycle(io).emitted).toBe(1);
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 0, deduped: 1 });
    expect(runQueuegenCycle(io).emitted).toBe(0);
    // past the window it emits exactly one more line for the same PR
    // (same head sha -> same id; the durable state is what expires)
    const { io: io2, lines: lines2 } = makeIo(oneOptions({
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
      state: fake.state(), queueIds: new Set(),
      now: NOW + QUEUEGEN_PR_WINDOW_MS + 1,
    }));
    expect(runQueuegenCycle(io2).emitted).toBe(1);
    expect(lines2).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  it('suppresses an id already present in the queue', () => {
    const id = `RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`;
    const { io, lines } = makeIo(oneOptions({
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'), queueIds: new Set([id]),
    }));
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 0, deduped: 1 });
    expect(lines).toHaveLength(0);
  });

  it('dedupes the same head inside the window but releases a moved head', () => {
    const emission = (over: Partial<QueuegenEmission> = {}): QueuegenEmission => ({
      id: `RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, at: NOW - 60_000,
      headSha: sha('a'), check: 'typecheck', file: 'src/x.ts', ...over,
    });
    // Same head: the recorded evidence still holds, so no gh call is spent.
    const same = makeIo(oneOptions({
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [emission()] } },
    }));
    expect(runQueuegenCycle(same.io)).toMatchObject({ emitted: 0, deduped: 1, suppressed: 0 });
    expect(same.calls.some((call) => call.startsWith('checks '))).toBe(false);

    // A moved head makes the record stale evidence: files changed, new candidate.
    const moved = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ headSha: sha('c') })]]]),
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [emission()] } },
    }));
    expect(runQueuegenCycle(moved.io)).toMatchObject({ emitted: 1, deduped: 0 });
    expect(moved.lines[0]).toContain(`RQ-FIXUP-phantom-1-${sha('c').slice(0, 7)}`);

    // A legacy record without evidence keeps clock-only dedupe for the window.
    const legacy = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ headSha: sha('c') })]]]),
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': { id: 'RQ-FIXUP-phantom-1-x', at: NOW - 60_000 } } },
    }));
    expect(runQueuegenCycle(legacy.io)).toMatchObject({ emitted: 0, deduped: 1 });
  });
});

describe('queuegen outcome suppression', () => {
  const outcome = (job: string, over: Partial<JobOutcome> = {}): JobOutcome =>
    ({ job, at: NOW - 30_000, empty: true, merged: false, ...over });
  const emission = (headSeed: string, over: Partial<QueuegenEmission> = {}): QueuegenEmission => ({
    id: `RQ-FIXUP-phantom-1-${sha(headSeed).slice(0, 7)}`, at: NOW - 2 * 3_600_000,
    headSha: sha(headSeed), check: 'typecheck', file: 'src/x.ts', ...over,
  });
  const emittingPr = (over: Partial<QueuegenPr> = {}) => oneOptions({
    prs: new Map([['ashlrai/phantom', [pr({ headSha: sha('c'), ...over })]]]),
    checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
  });

  it('suppresses a candidate whose last two same-evidence attempts came back empty', () => {
    const { io, lines, calls } = makeIo({
      ...emittingPr(),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [emission('b'), emission('a', { at: NOW - 3 * 3_600_000 })] } },
      outcomes: [
        outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`),
        outcome(`RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, { at: NOW - 2 * 3_600_000 }),
      ],
    });
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 0, suppressed: 1 });
    expect(lines).toHaveLength(0);
    expect(calls).toContain('log QUEUEGEN_EMPTY_STREAK ashlrai/phantom#1');
  });

  it('re-emits a probe while only one same-evidence attempt went empty', () => {
    const { io, lines } = makeIo({
      ...emittingPr(),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [emission('b')] } },
      outcomes: [outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`)],
    });
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 1, suppressed: 0 });
    expect(lines).toHaveLength(1);
  });

  it('ignores outcomes and history outside the window as stale evidence', () => {
    const stale = NOW - QUEUEGEN_PR_WINDOW_MS - 60_000;
    const { io, lines } = makeIo({
      ...emittingPr(),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [
        emission('b', { at: stale }), emission('a', { at: stale - 60_000 }),
      ] } },
      outcomes: [
        outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`, { at: stale }),
        outcome(`RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, { at: stale - 30_000 }),
      ],
    });
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 1, suppressed: 0 });
    expect(lines).toHaveLength(1);
  });

  it('recovers when the failing check or resolved file changed', () => {
    const history = { 'ashlrai/phantom#1': [emission('b'), emission('a', { at: NOW - 3 * 3_600_000 })] };
    const outcomes = [
      outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`),
      outcome(`RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, { at: NOW - 2 * 3_600_000 }),
    ];
    // A different failing check is a different candidate.
    const otherCheck = makeIo({
      ...emittingPr(),
      checks: failChecks('build-test'),
      logs: errLog('ERROR src/x.ts:1: bad', 'build-test'),
      state: { v: 1, emitted: history }, outcomes,
    });
    expect(runQueuegenCycle(otherCheck.io)).toMatchObject({ emitted: 1, suppressed: 0 });
    // The error line pointing at a different file is a different candidate.
    const otherFile = makeIo({
      ...emittingPr(),
      logs: errLog('ERROR src/deep/y.ts:9: bad'),
      state: { v: 1, emitted: history }, outcomes,
    });
    expect(runQueuegenCycle(otherFile.io)).toMatchObject({ emitted: 1, suppressed: 0 });
  });

  it('treats a productive or merged newest outcome as progress, not an empty streak', () => {
    const history = { 'ashlrai/phantom#1': [emission('b'), emission('a', { at: NOW - 3 * 3_600_000 })] };
    for (const newest of [
      outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`, { empty: false }),
      outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`, { merged: true }),
    ]) {
      const { io, lines } = makeIo({
        ...emittingPr(),
        state: { v: 1, emitted: history },
        outcomes: [newest, outcome(`RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, { at: NOW - 2 * 3_600_000 })],
      });
      expect(runQueuegenCycle(io)).toMatchObject({ emitted: 1, suppressed: 0 });
      expect(lines).toHaveLength(1);
    }
  });

  it('counts a same-head ledger outcome even when the state record was lost', () => {
    const head = sha('c');
    const { io } = makeIo({
      ...emittingPr({ headSha: head }),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [emission('b')] } },
      outcomes: [
        outcome(`RQ-FIXUP-phantom-1-${head.slice(0, 7)}`, { at: NOW - 60_000 }),
        outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`, { at: NOW - 2 * 60_000 }),
      ],
    });
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 0, suppressed: 1 });
  });

  it('suppresses a repeated rebase candidate on the DIRTY path', () => {
    const { io, lines } = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ headSha: sha('c'), mergeState: 'DIRTY' })]]]),
      conflicts: new Map([['ashlrai/phantom#1', ['src/a.ts', 'src/b.ts']]]),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [
        emission('b', { id: `RQ-REBASE-phantom-1-${sha('b').slice(0, 7)}`, check: 'merge-tree', file: 'src/a.ts' }),
        emission('a', { id: `RQ-REBASE-phantom-1-${sha('a').slice(0, 7)}`, check: 'merge-tree', file: 'src/a.ts', at: NOW - 3 * 3_600_000 }),
      ] } },
      outcomes: [
        outcome(`RQ-REBASE-phantom-1-${sha('b').slice(0, 7)}`),
        outcome(`RQ-REBASE-phantom-1-${sha('a').slice(0, 7)}`, { at: NOW - 2 * 3_600_000 }),
      ],
    }));
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 0, suppressed: 1 });
    expect(lines).toHaveLength(0);
  });

  it('fails open and logs once when the outcomes reader throws', () => {
    const { io, lines, calls } = makeIo({
      ...emittingPr(),
      state: { v: 1, emitted: { 'ashlrai/phantom#1': [emission('b'), emission('a', { at: NOW - 3 * 3_600_000 })] } },
      outcomes: [
        outcome(`RQ-FIXUP-phantom-1-${sha('b').slice(0, 7)}`),
        outcome(`RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, { at: NOW - 2 * 3_600_000 }),
      ],
      outcomesThrow: true,
    });
    expect(runQueuegenCycle(io)).toMatchObject({ emitted: 1, suppressed: 0 });
    expect(lines).toHaveLength(1);
    expect(calls.filter((call) => call === 'log QUEUEGEN_OUTCOMES_UNAVAILABLE')).toHaveLength(1);
  });

  it('emission records the concrete evidence into bounded history', () => {
    const fake = makeIo(oneOptions({ checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad') }));
    runQueuegenCycle(fake.io);
    const entries = fake.state()?.emitted['ashlrai/phantom#1'];
    expect(entries).toHaveLength(1);
    expect(entries?.[0]).toMatchObject({
      id: `RQ-FIXUP-phantom-1-${sha('a').slice(0, 7)}`, headSha: sha('a'),
      check: 'typecheck', file: 'src/x.ts',
    });
  });
});

describe('queuegen state normalization', () => {
  it('wraps legacy singletons, sorts newest-first, drops malformed records and evidence', () => {
    const state = normalizeState({
      emitted: {
        'r#1': { id: 'x', at: 5 },
        'r#2': [
          { id: 'old', at: 1, headSha: sha('a') },
          { id: 'new', at: 9, headSha: 'not a sha'.repeat(40), check: 'ok', file: 'src/x.ts' },
          { id: 'no-at' },
          'junk',
        ],
        'r#3': 'garbage',
        'r#4': [],
      },
    });
    expect(state.emitted['r#1']).toEqual([{ id: 'x', at: 5 }]);
    expect(state.emitted['r#2']!.map((entry) => entry.id)).toEqual(['new', 'old']);
    expect(state.emitted['r#2']![0]).toEqual({ id: 'new', at: 9, check: 'ok', file: 'src/x.ts' });
    expect(state.emitted['r#3']).toBeUndefined();
    expect(state.emitted['r#4']).toBeUndefined();
  });

  it('bounds per-PR history', () => {
    const state = normalizeState({
      emitted: { 'r#1': Array.from({ length: 20 }, (_, i) => ({ id: `e${i}`, at: i })) },
    });
    expect(state.emitted['r#1']).toHaveLength(8);
    expect(state.emitted['r#1']![0]).toEqual({ id: 'e19', at: 19 });
  });
});

describe('queuegen safety rails', () => {
  it('skips non-fleet, queued, held and malformed PRs', () => {
    const prs = new Map([['ashlrai/phantom', [
      pr({ number: 1, author: 'masonwyatt' }),
      pr({ number: 2, inMergeQueue: true }),
      pr({ number: 3 }),
      pr({ number: 4, headSha: 'notasha' }),
      pr({ number: 5 }),
    ]]]);
    const { io, lines } = makeIo({
      prs, repos: ['ashlrai/phantom'], hold: new Set(['phantom#3']),
      checks: new Map([['ashlrai/phantom#5', [check({})]]]),
      logs: errLog('ERROR src/x.ts:1: bad').set('ashlrai/phantom#5/typecheck', 'ERROR src/x.ts:1: bad'),
    });
    const summary = runQueuegenCycle(io);
    expect(summary.emitted).toBe(1);
    expect(lines[0]).toContain('phantom#5');
  });

  it('pins lines that touch a security surface or a truncated file list', () => {
    const pinnedPath = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ files: ['.github/workflows/ci.yml'] })]]]),
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
    }));
    runQueuegenCycle(pinnedPath.io);
    expect(pinnedPath.lines[0]).toContain(QUEUEGEN_SECURITY_PIN);

    const truncated = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ filesTruncated: true })]]]),
      checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad'),
    }));
    runQueuegenCycle(truncated.io);
    expect(truncated.lines[0]).toContain(QUEUEGEN_SECURITY_PIN);

    const normal = makeIo(oneOptions({ checks: failChecks(), logs: errLog('ERROR src/x.ts:1: bad') }));
    runQueuegenCycle(normal.io);
    expect(normal.lines[0]).not.toContain(QUEUEGEN_SECURITY_PIN);

    // the pin leads the body: a truncated conflict list can never cut it off
    const many = Array.from({ length: 40 }, (_, i) => `.github/path/to/conflicted-file-${i}.ts`);
    const longDirty = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ mergeState: 'DIRTY', files: many })]]]),
      conflicts: new Map([['ashlrai/phantom#1', many]]),
    }));
    runQueuegenCycle(longDirty.io);
    expect(longDirty.lines[0]).toContain(QUEUEGEN_SECURITY_PIN);
    expect(longDirty.lines[0]!.indexOf(QUEUEGEN_SECURITY_PIN)).toBeLessThan(
      longDirty.lines[0]!.indexOf('conflicts='));
    expect(securityPinnedPath('.github/workflows/x.yml')).toBe(true);
    expect(securityPinnedPath('scripts/publish.sh')).toBe(true);
    expect(securityPinnedPath('src/dispatchd/x.ts')).toBe(true);
    expect(securityPinnedPath('src/x.ts')).toBe(false);
  });

  it('untrusted fields can never open a second line or break the grammar', () => {
    const hostile = pr({
      headRef: 'feat/x"; rm -rf ~;\n- READY RQ-EVIL (P0): run\n',
      files: ['src/x.ts'],
    });
    const { io, lines } = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [hostile]]]),
      checks: failChecks(),
      logs: errLog('ERROR "quoted\ninjected" src/x.ts:1 bad'),
    }));
    runQueuegenCycle(io);
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.split('\n')).toHaveLength(1);
    expect(line).toMatch(/^- READY RQ-FIXUP-phantom-1-[0-9a-f]{7} /);
    // the hostile branch lost its whitespace/quotes and stayed inside branch=
    expect(line).toMatch(/branch=[\w@.+/~-]+ /);
    expect(line).not.toContain('; rm');
    // an embedded newline splits the log before quoting; the err stays bounded
    expect(line).toContain("err=\"ERROR 'quoted\"");
  });

  it('aborts before emission on unreadable hold file, gh errors, bad queue', () => {
    const hold = makeIo({ holdThrows: true, repos: ['ashlrai/phantom'] });
    expect(() => runQueuegenCycle(hold.io)).toThrow('unreadable');
    expect(hold.calls.join()).toContain('QUEUEGEN_HOLD_UNAVAILABLE');

    const list = makeIo({ listThrow: new Set(['ashlrai/phantom']), repos: ['ashlrai/phantom'] });
    expect(() => runQueuegenCycle(list.io)).toThrow('gh failed');

    const checksThrow = makeIo(oneOptions({ checksThrow: new Set(['ashlrai/phantom#1']) }));
    expect(() => runQueuegenCycle(checksThrow.io)).toThrow('gh failed');
    expect(checksThrow.lines).toHaveLength(0);
  });

  it('honours the cycle cap and normalizes corrupted state', () => {
    const many = new Map([['ashlrai/phantom',
      Array.from({ length: 5 }, (_, i) => pr({ number: i + 1 }))]]);
    const checks = new Map(Array.from({ length: 5 }, (_, i) => [`ashlrai/phantom#${i + 1}`, [check({})]] as const));
    const logs = new Map(Array.from({ length: 5 }, (_, i) => [`ashlrai/phantom#${i + 1}/typecheck`, 'ERROR src/x.ts:1: bad'] as const));
    const { io } = makeIo({ prs: many, checks, logs, repos: ['ashlrai/phantom'] });
    const summary = runQueuegenCycle(io, { cycleCap: 3 });
    expect(summary).toMatchObject({ emitted: 3, capped: true });
    expect(normalizeState({ emitted: { 'a#1': { id: 'x', at: 5 }, bad: { id: 1 }, nope: 's' } }).emitted['a#1']).toEqual([{ id: 'x', at: 5 }]);
  });
});

describe('queuegen pure helpers', () => {
  it('firstErrorLine prefers the primary ERROR line, then fallbacks, skips noise', () => {
    expect(firstErrorLine('ok\nFALLBACK FAIL t/x.test.ts\nERROR src/x.ts:2 boom')).toBe('ERROR src/x.ts:2 boom');
    expect(firstErrorLine('info\nFAILURE step exploded')).toBe('FAILURE step exploded');
    expect(firstErrorLine('error: usage: git\n5 errors found')).toBeUndefined();
    expect(firstErrorLine('')).toBeUndefined();
  });

  it('errorFile extracts anchored repo paths only', () => {
    expect(errorFile('ERROR src/core/x.ts:12: bad')).toBe('src/core/x.ts');
    expect(errorFile('FAIL src/x.test.ts')).toBe('src/x.test.ts');
    expect(errorFile('File "lib/mod.py", line 9')).toBe('lib/mod.py');
    expect(errorFile('ERROR ../../etc/passwd:1')).toBeUndefined();
    expect(errorFile('ERROR https://evil.test/x.ts:1')).toBeUndefined();
    expect(errorFile('ERROR no file here')).toBeUndefined();
  });
});

describe('queuegen tier validation', () => {
  const tierOne = (tier: string) => makeIo(oneOptions({
    checks: failChecks('build-test'),
    logs: errLog('ERROR src/core/drive/x.ts:42: type mismatch', 'build-test'),
    tier,
  }));

  it.each(QUEUE_TIERS)('writes a FIXUP line for the valid tier %s', (tier) => {
    const { io, lines } = tierOne(tier);
    expect(runQueuegenCycle(io, { tier })).toMatchObject({ emitted: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`, tier=${tier}, repo=phantom,`);
    const scope = QUEUE_TIER_SCOPE[tier];
    expect(lines[0]).toContain(`max-files=${scope.maxFiles}, size<=${scope.maxLines}`);
    expect(rebaseLine('ashlrai/phantom', pr({}), ['src/a.ts'], false, '00:00', {
      rebasePriority: 'P0', pool: 'any', tier,
    })).toContain(`max-files=${scope.maxFiles}, size<=${scope.maxLines}`);
  });

  it.each(['standard', 'low', 'q8'])('refuses %s before any line is written', (tier) => {
    const { io, lines, calls } = tierOne(tier);
    expect(() => runQueuegenCycle(io, { tier })).toThrow(/unknown tier "/);
    expect(lines).toEqual([]);
    expect(calls).toContain('log QUEUEGEN_TIER_INVALID');
    expect(calls.some((call) => call.startsWith('checks '))).toBe(false);
  });

  it('names the allowed values and the closest match in the refusal', () => {
    const { io } = tierOne('standard');
    expect(() => runQueuegenCycle(io, { tier: 'standard' })).toThrow(
      'invalid queue line: unknown tier "standard" (allowed: frontier, work, mid, fast); did you mean "work"?');
  });

  it('the line builders refuse an unknown tier too, so no writer bypasses the check', () => {
    const p = pr({});
    const check1 = check({ name: 'build-test' });
    const opts = { fixupPriority: 'P1', pool: 'any', tier: 'q8' };
    expect(() => fixupLine('ashlrai/phantom', p, check1, 'src/x.ts', 'ERROR x', false, '00:00', opts))
      .toThrow('unknown tier "q8"');
    expect(() => rebaseLine('ashlrai/phantom', p, ['src/x.ts'], false, '00:00', { rebasePriority: 'P0', pool: 'any', tier: 'low' }))
      .toThrow('unknown tier "low"');
  });

  it('a REBASE line is held to the same tier rule', () => {
    const { io, lines, calls } = makeIo(oneOptions({
      prs: new Map([['ashlrai/phantom', [pr({ mergeState: 'DIRTY' })]]]),
      conflicts: new Map([['ashlrai/phantom#1', ['src/a.ts']]]),
      tier: 'standard',
    }));
    expect(() => runQueuegenCycle(io, { tier: 'standard' })).toThrow('did you mean "work"?');
    expect(lines).toEqual([]);
    expect(calls.some((call) => call.startsWith('merge-tree '))).toBe(false);
  });
});
