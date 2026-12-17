import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  emptyGateSkips, emptyRetryBlocks, latestJobAttempts, readReadyRetryBlocks, taskHash,
  type EmptyRetryIo,
} from '../src/core/fleet/empty-retry.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const NOW_S = NOW_MS / 1000;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (msAgo: number) => new Date(NOW_MS - msAgo).toISOString();

const PROMPT = [
  'Job RQ-T-1 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:',
  '',
  'RQ-T-1 (pool claude, tier work, repo phantom): Fix the flaky fleet test suite',
  '',
].join('\n');
const PROMPT_HASH = sha256(PROMPT);
const TASK_HASH = taskHash('RQ-T-1', PROMPT);

const claim = (over: Record<string, unknown> = {}) => ({
  event: 'claim', job: 'RQ-T-1', repo: 'phantom', lane: 'claude',
  task_hash: TASK_HASH, prompt_hash: PROMPT_HASH, ts: iso(7200_000), ...over,
});
const finish = (over: Record<string, unknown> = {}) => ({
  event: 'finish', job: 'RQ-T-1', repo: 'phantom', lane: 'claude',
  empty: true, failure_reason: 'provider_rate_limit', ts: iso(3600_000), ...over,
});

describe('latestJobAttempts', () => {
  it('merges a finish over its claim and drops non-dict rows', () => {
    const latest = latestJobAttempts([
      'junk', null, 42,
      claim(), finish(),
      { event: 'finish', job: 'RQ-OTHER', repo: 'phantom', lane: 'devin', empty: true, ts: iso(1000) },
    ]);
    expect(latest.size).toBe(2);
    const row = latest.get('RQ-T-1')!;
    expect(row['task_hash']).toBe(TASK_HASH);
    expect(row['prompt_hash']).toBe(PROMPT_HASH);
    expect(row['empty']).toBe(true);
  });

  it('a newer claim invalidates the older finish evidence', () => {
    const latest = latestJobAttempts([claim(), finish(), claim({ ts: iso(500_000) })]);
    expect(latest.has('RQ-T-1')).toBe(false);
  });

  it('a second finish replaces the first for the same job', () => {
    const latest = latestJobAttempts([
      claim(), finish({ failure_reason: 'provider_rate_limit' }),
      claim({ ts: iso(500_000) }), finish({ ts: iso(400_000), failure_reason: 'sandbox_denied' }),
    ]);
    expect(latest.get('RQ-T-1')!['failure_reason']).toBe('sandbox_denied');
  });
});

describe('emptyRetryBlocks', () => {
  const identity = { repo: 'phantom', prompt_hash: PROMPT_HASH, task_hash: TASK_HASH };
  const attempts = () => latestJobAttempts([claim(), finish()]).values();

  it('blocks the finished attempt lane for a matching fresh empty', () => {
    const blocks = emptyRetryBlocks(identity, attempts(), NOW_S);
    expect(blocks.get('claude')).toBe('provider_rate_limit');
  });

  it('matches on task_hash alone and on prompt_hash alone', () => {
    const byTask = emptyRetryBlocks(
      { repo: 'phantom', task_hash: TASK_HASH }, attempts(), NOW_S);
    const byPrompt = emptyRetryBlocks(
      { repo: 'phantom', prompt_hash: PROMPT_HASH }, attempts(), NOW_S);
    expect(byTask.get('claude')).toBe('provider_rate_limit');
    expect(byPrompt.get('claude')).toBe('provider_rate_limit');
    expect(emptyRetryBlocks(
      { repo: 'phantom', task_hash: 'nope', prompt_hash: 'nope' }, attempts(), NOW_S).size).toBe(0);
  });

  it('skips repo mismatches, non-empty finishes and unlisted reasons', () => {
    for (const row of [
      finish({ repo: 'other' }),
      finish({ empty: false }),
      finish({ empty: 1 }),
      finish({ failure_reason: 'worker_crash' }),
      finish({ failure_reason: null, capability_failure: 'not_a_reason' }),
      finish({ failure_reason: null, failure_class: 'failed_empty_unknown' }),
      finish({ ts: 'not-a-date' }),
      finish({ ts: '2026-11-26T12:00:00.000' }), // naive stamp: no zone, never counts
    ]) {
      expect(emptyRetryBlocks(identity, latestJobAttempts([claim(), row]).values(), NOW_S).size).toBe(0);
    }
    // capability_failure wins over failure_reason when both are present.
    const both = emptyRetryBlocks(identity,
      latestJobAttempts([claim(), finish({ capability_failure: 'sandbox_denied' })]).values(), NOW_S);
    expect(both.get('claude')).toBe('sandbox_denied');
  });

  it('maps Devin empty failure_class labels onto shared retry reasons', () => {
    const auth = emptyRetryBlocks(identity,
      latestJobAttempts([claim({ lane: 'devin' }), finish({ lane: 'devin', failure_reason: null, failure_class: 'authentication' })]).values(), NOW_S);
    const quota = emptyRetryBlocks(identity,
      latestJobAttempts([claim({ lane: 'devin' }), finish({ lane: 'devin', failure_reason: null, failure_class: 'quota' })]).values(), NOW_S);
    expect(auth.get('devin')).toBe('provider_authentication');
    expect(quota.get('devin')).toBe('provider_usage_limit');
  });

  it('expires evidence at 24h and rejects future or naive stamps', () => {
    expect(emptyRetryBlocks(identity,
      latestJobAttempts([claim(), finish({ ts: iso(86_400_000) })]).values(), NOW_S).size).toBe(0);
    expect(emptyRetryBlocks(identity,
      latestJobAttempts([claim(), finish({ ts: iso(-60_000) })]).values(), NOW_S).size).toBe(0);
    expect(emptyRetryBlocks(identity,
      latestJobAttempts([claim(), finish({ ts: '2026-11-26T11:00:00' })]).values(), NOW_S).size).toBe(0);
    // strftime %z shape without a colon parses too.
    const stamped = emptyRetryBlocks(identity,
      latestJobAttempts([claim(), finish({ ts: '2026-11-26T11:00:00+0000' })]).values(), NOW_S);
    expect(stamped.get('claude')).toBe('provider_rate_limit');
  });

  it('fails open on an empty identity', () => {
    expect(emptyRetryBlocks({}, attempts(), NOW_S).size).toBe(0);
    expect(emptyRetryBlocks(null, attempts(), NOW_S).size).toBe(0);
    expect(emptyRetryBlocks(undefined, attempts(), NOW_S).size).toBe(0);
  });
});

describe('taskHash', () => {
  it('normalizes job id, attrs, case and whitespace', () => {
    const other = 'RQ-T-1 (pool devin, tier frontier, repo other):   fix THE flaky fleet test suite  ';
    expect(taskHash('RQ-T-1', other)).toBe(TASK_HASH);
  });

  it('returns null without a matching attrs line or enough text', () => {
    expect(taskHash('RQ-T-1', 'no header here')).toBeNull();
    expect(taskHash('RQ-T-1', 'RQ-T-1 (pool x): tiny')).toBeNull();
  });
});

describe('readReadyRetryBlocks', () => {
  const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n';
  const LEDGER = [JSON.stringify(claim()), JSON.stringify(finish())].join('\n') + '\n';
  const home = '/dispatchd-home';
  const repoDir = join(home, 'Projects', 'ashlrai', 'phantom');
  const jobLog = join('/runs', 'RQ-T-1.log');

  const io = (over: Partial<EmptyRetryIo> = {}): EmptyRetryIo => ({
    isDirectory: async () => true,
    readPrompt: async path => (path === '/runs/queue/prompts/RQ-T-1.md' ? PROMPT : ''),
    statFile: async () => null,
    readTail: async () => null,
    gitBase: async dir => (dir === repoDir ? 'a'.repeat(40) : null),
    ...over,
  });

  it('returns undefined without ready text, a ledger, or the dispatchd host', async () => {
    const base = { home, now: NOW_MS, io: io() };
    expect(await readReadyRetryBlocks('/runs', null, null, LEDGER, base)).toBeUndefined();
    expect(await readReadyRetryBlocks('/runs', READY, null, null, base)).toBeUndefined();
    expect(await readReadyRetryBlocks('/runs', READY, null, LEDGER,
      { ...base, io: io({ isDirectory: async () => false }) })).toBeUndefined();
  });

  it('maps a job to its blocked lanes from the ledger', async () => {
    const blocks = await readReadyRetryBlocks('/runs', READY, null, LEDGER,
      { home, now: NOW_MS, io: io() });
    expect(blocks?.get('RQ-T-1')?.get('claude')).toBe('provider_rate_limit');
    expect(blocks?.size).toBe(1);
  });

  it('replays the Devin retry limit across claims or re-cuts without counting duplicate finishes', async () => {
    const start = claim({ lane: 'devin' });
    const end = finish({ lane: 'devin', exit_code: 1, failure_reason: 'agent_exit_nonzero', failure_class: 'failed_empty_unknown' });
    const retry = finish({ ...end, ts: iso(1000) });
    const replay = async (rows: Record<string, unknown>[]) => {
      const ledger = rows.map(row => JSON.stringify(row)).join('\n');
      const blocks = await readReadyRetryBlocks('/runs', READY, null, ledger, { home, now: NOW_MS, io: io() });
      return blocks?.get('RQ-T-1')?.get('devin');
    };
    for (const tail of [[end], [retry], [start, end], [start], [start, { ...retry, exit_code: 0 }]]) {
      expect(await replay([start, end, ...tail])).toBeUndefined();
    }
    expect(await replay([start, end, start, retry])).toBe('devin_exit_1_empty_repeated');
    expect(await replay([start, end, { ...start, job: 'recut' }, { ...retry, job: 'recut' }]))
      .toBe('devin_exit_1_empty_repeated');
  });

  it('contributes no blocks when the repo origin/HEAD does not resolve', async () => {
    const blocks = await readReadyRetryBlocks('/runs', READY, null, LEDGER,
      { home, now: NOW_MS, io: io({ gitBase: async () => null }) });
    expect(blocks?.size ?? 0).toBe(0);
  });

  it('backfills capability_failure from a fresh matching job log', async () => {
    const ts = iso(3600_000);
    const ledger = [
      JSON.stringify(claim()),
      JSON.stringify(finish({ ts, failure_reason: 'provider_rate_limit' })),
    ].join('\n') + '\n';
    const blocks = await readReadyRetryBlocks('/runs', READY, null, ledger,
      {
        home, now: NOW_MS,
        io: io({
          statFile: async path => (path === jobLog
            ? { mtimeMs: Date.parse(ts), size: 100 } : null),
          readTail: async path => (path === jobLog
            ? 'gh: failed to read configuration: /Users/x/.config/gh/hosts.yml: operation not permitted\n' : null),
        }),
      });
    // capability_failure outranks failure_reason once the log scan stamps it.
    expect(blocks?.get('RQ-T-1')?.get('claude')).toBe('empty_capability_gh_unavailable');
  });

  it('ignores a log whose mtime disagrees with the finish', async () => {
    const ts = iso(3600_000);
    const ledger = [
      JSON.stringify(claim()),
      JSON.stringify(finish({ ts, failure_reason: undefined })),
    ].join('\n') + '\n';
    const blocks = await readReadyRetryBlocks('/runs', READY, null, ledger,
      {
        home, now: NOW_MS,
        io: io({
          statFile: async path => (path === jobLog
            ? { mtimeMs: Date.parse(ts) + 120_001, size: 100 } : null),
          readTail: async () => 'gh: operation not permitted\n',
        }),
      });
    expect(blocks?.size ?? 0).toBe(0);
  });
});

describe('derivedRowCodes empty-retry gate', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n';
  const rowFor = (blocks: ReadonlyMap<string, ReadonlyMap<string, string>> | null) =>
    parseReadyMarketRows(READY, null, null, null, blocks).rows[0]!;

  it('names the specific reason on the blocked lane', () => {
    const row = rowFor(new Map([['RQ-T-1', new Map([['claude', 'provider_rate_limit']])]]));
    expect(row.retryBlocks?.get('claude')).toBe('provider_rate_limit');
    const codes = derivedRowCodes(row, 'claude', marketLaneView('claude', 0, 2, false, ctx));
    expect(codes).toContain('provider_rate_limit');
    expect(codes).not.toContain('empty_retry_requires_included_capacity');
  });

  it('collapses to empty_retry_requires_included_capacity off included lanes', () => {
    const row = rowFor(new Map([['RQ-T-1', new Map([['claude', 'provider_rate_limit']])]]));
    // devin is a builtin metered lane: any live block demands included capacity.
    const codes = derivedRowCodes(row, 'devin', marketLaneView('devin', 0, 2, false, ctx));
    expect(codes).toEqual(['empty_retry_requires_included_capacity']);
    // An unblocked included lane still passes the row.
    const open = derivedRowCodes(row, 'codex-personal', marketLaneView('codex-personal', 0, 2, false, ctx));
    expect(open).toEqual(['deferred_after_selection']);
  });

  it('flags auth failure for provider_authentication blocks', () => {
    const row = rowFor(new Map([['RQ-T-1', new Map([['claude', 'provider_authentication']])]]));
    const codes = derivedRowCodes(row, 'claude', marketLaneView('claude', 0, 2, false, ctx));
    expect(codes).toEqual(['auth_failed_or_zero_quota', 'provider_authentication']);
  });

  it('leaves rows unchanged when no retry evidence is supplied', () => {
    const row = rowFor(null);
    expect(row.retryBlocks ?? null).toBeNull();
    const codes = derivedRowCodes(row, 'claude', marketLaneView('claude', 0, 2, false, ctx));
    expect(codes).toEqual(['deferred_after_selection']);
  });
});

describe('emptyGateSkips', () => {
  const skip = (over: Record<string, unknown> = {}) => JSON.stringify({
    event: 'skipped_empty', job: 'RQ-T-1', repo: 'phantom', lane: 'claude',
    reason: 'task_empty_repeat_24h', ts: iso(600_000), ...over,
  });
  const ledger = (...rows: string[]) => rows.join('\n') + '\n';

  it('returns an empty map for a missing ledger and ignores unrelated rows', () => {
    expect(emptyGateSkips(null).size).toBe(0);
    expect(emptyGateSkips(ledger(
      JSON.stringify({ event: 'claim', job: 'RQ-T-1' }),
      'not json',
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-T-1', code: 11 }),
    )).size).toBe(0);
  });

  it('records the newest reason decline per job', () => {
    const skips = emptyGateSkips(ledger(
      skip(), skip({ reason: 'prompt_empty_same_base_24h' }),
      skip({ job: 'RQ-T-2', reason: 'upkeep_empty_same_base' }),
    ));
    expect(skips.get('RQ-T-1')).toBe('prompt_empty_same_base_24h');
    expect(skips.get('RQ-T-2')).toBe('upkeep_empty_same_base');
  });

  it('ignores precheck declines, dry runs, unsafe ids and foreign producers', () => {
    const skips = emptyGateSkips(ledger(
      skip({ code: 11, reason: 'already_merged' }),
      skip({ precheck_code: 12 }),
      skip({ applied: false }),
      skip({ job: 'bad id!' }),
      skip({ schema: 'fleet.session-pool.v1' }),
      skip({ reason: 'Has Spaces And CAPS' }),
    ));
    // Only the unsafe-reason row survives, collapsed to the generic code.
    expect([...skips.entries()]).toEqual([['RQ-T-1', 'skipped_empty']]);
    expect(skips.size).toBe(1);
  });

  it('lets applied:false veto an earlier verdict and a later skip re-arm it', () => {
    const vetoed = emptyGateSkips(ledger(skip(), skip({ applied: false })));
    expect(vetoed.size).toBe(0);
    const rearmed = emptyGateSkips(ledger(skip(), skip({ applied: false }), skip()));
    expect(rearmed.get('RQ-T-1')).toBe('task_empty_repeat_24h');
  });

  it('supersedes on resolution events but not on claims, launches or DONE-NOOP outcomes', () => {
    for (const [event, over] of [
      ['finish', {}], ['launch_terminal', {}], ['publish', {}], ['task_outcome', {}],
      ['outcome', { state: 'MERGED' }],
    ] as const) {
      const skips = emptyGateSkips(ledger(skip(), JSON.stringify({ event, job: 'RQ-T-1', ...over })));
      expect(skips.size, event).toBe(0);
    }
    // A claim or launch is an in-flight attempt, not a resolution: the gate's
    // decline still stands until the attempt's finish evidence lands.
    for (const event of ['claim', 'launch', 'batch_claim']) {
      const skips = emptyGateSkips(ledger(skip(), JSON.stringify({ event, job: 'RQ-T-1' })));
      expect(skips.get('RQ-T-1'), event).toBe('task_empty_repeat_24h');
    }
    // dispatchd's DONE-NOOP declines carry launched:false — refused, not resolved.
    const declined = emptyGateSkips(ledger(
      skip(), JSON.stringify({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-T-1', launched: false })));
    expect(declined.get('RQ-T-1')).toBe('task_empty_repeat_24h');
  });

  it('reads the job id across the ledger dialect keys', () => {
    const skips = emptyGateSkips(ledger(
      JSON.stringify({ type: 'skipped_empty', job_id: 'RQ-T-9', reason: 'rebase_retry_exhausted_3x_inspect_claims_change_head_or_task' })));
    expect(skips.get('RQ-T-9')).toBe('rebase_retry_exhausted_3x_inspect_claims_change_head_or_task');
  });
});

describe('derivedRowCodes empty-gate skip', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n';
  const rowFor = (skips: ReadonlyMap<string, string> | null) =>
    parseReadyMarketRows(READY, null, null, null, null, skips).rows[0]!;

  it('replaces the post-selection deferral with the recorded decline', () => {
    const row = rowFor(new Map([['RQ-T-1', 'task_empty_repeat_24h']]));
    expect(row.emptySkip).toBe('task_empty_repeat_24h');
    const codes = derivedRowCodes(row, 'claude', marketLaneView('claude', 0, 2, false, ctx));
    expect(codes).toEqual(['task_empty_repeat_24h']);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('keeps genuine market rejections beside the decline', () => {
    const row = rowFor(new Map([['RQ-T-1', 'upkeep_empty_same_base']]));
    // cursor is not a builtin lane in this ctx: it rejects the row on
    // eligibility, and the empty-gate verdict still reports beside it.
    const codes = derivedRowCodes(row, 'cursor', marketLaneView('cursor', 0, 2, false, ctx));
    expect(codes[codes.length - 1]).toBe('upkeep_empty_same_base');
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('leaves rows unchanged when no skip evidence is supplied', () => {
    const row = rowFor(null);
    expect(row.emptySkip ?? null).toBeNull();
    const codes = derivedRowCodes(row, 'claude', marketLaneView('claude', 0, 2, false, ctx));
    expect(codes).toEqual(['deferred_after_selection']);
  });
});
