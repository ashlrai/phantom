import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  emptyRetryBlocks, latestJobAttempts, readReadyRetryBlocks, taskHash,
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
  const repoDir = `${home}/Projects/ashlrai/phantom`;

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
          statFile: async path => (path === '/runs/RQ-T-1.log'
            ? { mtimeMs: Date.parse(ts), size: 100 } : null),
          readTail: async path => (path === '/runs/RQ-T-1.log'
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
          statFile: async path => (path === '/runs/RQ-T-1.log'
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
