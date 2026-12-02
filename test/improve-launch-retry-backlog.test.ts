import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LAUNCH_RETRY_MAX_ITEMS,
  LAUNCH_RETRY_MIN_DAYS,
  LAUNCH_RETRY_MIN_JOBS,
  foldLaunchRetryCells,
  launchRetryBacklogItems,
} from '../src/core/improve/launch-retry-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const NOW = Date.now();
const ago = (hours: number): string => new Date(NOW - hours * HOUR).toISOString();

// Fixed UTC anchors keep the distinct-day assertions independent of the
// wall clock: D2/D1/D0 are three consecutive UTC dates, NOW_MS sits at
// D0 noon so every stamp below lands inside the 168h window.
const NOW_MS = Date.parse('2026-11-20T12:00:00.000Z');
const at = (day: 'D2' | 'D1' | 'D0', hhmm: string): string =>
  ({ D2: '2026-11-18', D1: '2026-11-19', D0: '2026-11-20' })[day] + `T${hhmm}:00.000Z`;

/** A launch_failed verdict in the producer's exact shape (dispatchd metric() + launch_failure()). */
const failRow = (job: string, stamp: string, opts: {
  action?: string; reason?: string; lane?: string | null; failureClass?: string | null;
  attempt?: number | null; maxAttempts?: number | null; extra?: Record<string, unknown>;
} = {}): string => J({
  event: 'launch_failed',
  job,
  reason: opts.reason ?? 'provider_unavailable',
  class: opts.failureClass === undefined ? 'retryable' : opts.failureClass,
  attempt: opts.attempt === undefined ? 1 : opts.attempt,
  max_attempts: opts.maxAttempts === undefined ? 3 : opts.maxAttempts,
  action: opts.action ?? 'retry',
  retry_at: null,
  ...(opts.lane === null ? {} : { lane: opts.lane ?? 'codex' }),
  ts: stamp,
  ...opts.extra,
});

describe('foldLaunchRetryCells', () => {
  it('groups launch_failed rows by (action, reason) with distinct-job counts', () => {
    const cells = foldLaunchRetryCells([
      failRow('RQ-A', at('D2', '10:00')), failRow('RQ-B', at('D1', '09:00')), failRow('RQ-C', at('D0', '08:00')),
      failRow('RQ-G1', at('D1', '10:00'), { action: 'give_up', reason: 'authentication', failureClass: 'permanent' }),
      failRow('RQ-G2', at('D0', '09:00'), { action: 'give_up', reason: 'authentication', failureClass: 'permanent' }),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(2);
    const retry = cells.find((c) => c.kind === 'retry')!;
    expect(retry.reason).toBe('provider_unavailable');
    expect(retry.jobs).toBe(3);
    expect(retry.rows).toBe(3);
    expect(retry.days).toBe(3);
    expect(retry.examples).toEqual(['RQ-A', 'RQ-B', 'RQ-C']);
    expect(retry.lanes).toEqual([{ text: 'codex', count: 3 }]);
    expect(retry.classes).toEqual([{ text: 'retryable', count: 3 }]);
    const giveUp = cells.find((c) => c.kind === 'give-up')!;
    expect(giveUp.reason).toBe('authentication');
    expect(giveUp.jobs).toBe(2);
    expect(giveUp.classes).toEqual([{ text: 'permanent', count: 2 }]);
  });

  it('keeps retry and give-up verdicts on the same reason in separate cells', () => {
    const cells = foldLaunchRetryCells([
      failRow('RQ-T1', at('D2', '10:00'), { reason: 'launch_timeout' }),
      failRow('RQ-T2', at('D1', '09:00'), { reason: 'launch_timeout' }),
      failRow('RQ-T3', at('D0', '08:00'), { reason: 'launch_timeout' }),
      failRow('RQ-G1', at('D2', '11:00'), { reason: 'launch_timeout', action: 'give_up', attempt: 3 }),
      failRow('RQ-G2', at('D1', '10:00'), { reason: 'launch_timeout', action: 'give_up', attempt: 3 }),
      failRow('RQ-G3', at('D0', '09:00'), { reason: 'launch_timeout', action: 'give_up', attempt: 3 }),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(2);
    const giveUp = cells.find((c) => c.kind === 'give-up')!;
    expect(giveUp.maxAttempt).toBe(3);
    expect(giveUp.jobs).toBe(3);
  });

  it('counts one job\'s three attempts once toward the distinct-job bar', () => {
    const cells = foldLaunchRetryCells([
      failRow('RQ-SEQUENCE', at('D2', '10:00'), { attempt: 1 }),
      failRow('RQ-SEQUENCE', at('D1', '10:00'), { attempt: 2 }),
      failRow('RQ-SEQUENCE', at('D0', '10:00'), { action: 'give_up', attempt: 3 }),
      failRow('RQ-OTHER1', at('D1', '11:00')),
      failRow('RQ-OTHER2', at('D0', '11:00')),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(2);
    const retry = cells.find((c) => c.kind === 'retry')!;
    // RQ-SEQUENCE's two retry rows plus the two other jobs: three distinct jobs.
    expect(retry.jobs).toBe(3);
    expect(retry.rows).toBe(4);
    const giveUp = cells.find((c) => c.kind === 'give-up')!;
    expect(giveUp.jobs).toBe(1);
  });

  it('keeps an unrecognized well-formed reason visible as its own cell', () => {
    const cells = foldLaunchRetryCells([
      failRow('RQ-N1', at('D2', '10:00'), { reason: 'quota_wall_v2' }),
      failRow('RQ-N2', at('D1', '09:00'), { reason: 'quota_wall_v2' }),
      failRow('RQ-N3', at('D0', '08:00'), { reason: 'quota_wall_v2' }),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.reason).toBe('quota_wall_v2');
  });

  it('reads absent class and lane fields as unrecorded, never guessed', () => {
    const cells = foldLaunchRetryCells([
      // The no-line give_up variant: no class, no max_attempts, no lane.
      J({ event: 'launch_failed', job: 'RQ-B1', reason: 'launch_script_error', action: 'give_up', attempt: 1, ts: at('D2', '10:00') }),
      J({ event: 'launch_failed', job: 'RQ-B2', reason: 'launch_script_error', action: 'give_up', attempt: 1, ts: at('D1', '09:00') }),
      J({ event: 'launch_failed', job: 'RQ-B3', reason: 'launch_script_error', action: 'give_up', attempt: 1, ts: at('D0', '08:00') }),
      // Malformed class/lane values degrade to the unrecorded labels.
      failRow('RQ-B4', at('D0', '09:30'), { action: 'give_up', reason: 'launch_script_error', failureClass: 'weird', lane: 'bad lane!' }),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.kind).toBe('give-up');
    expect(cells[0]!.jobs).toBe(4);
    // 'weird' is outside the closed class set and 'bad lane!' outside the
    // lane shape: both fold as the unrecorded labels, never guessed.
    expect(cells[0]!.classes).toEqual([{ text: 'unrecorded', count: 4 }]);
    expect(cells[0]!.lanes).toEqual([{ text: 'unknown', count: 4 }]);
  });

  it('drops malformed, off-contract and unplaceable rows', () => {
    const cells = foldLaunchRetryCells([
      // Missing or malformed required fields.
      J({ event: 'launch_failed', reason: 'provider_unavailable', action: 'retry', ts: at('D1', '10:00') }),
      J({ event: 'launch_failed', job: 'bad job id', reason: 'provider_unavailable', action: 'retry', ts: at('D1', '10:00') }),
      J({ event: 'launch_failed', job: 'RQ-NOREASON', action: 'retry', ts: at('D1', '10:00') }),
      J({ event: 'launch_failed', job: 'RQ-BADREASON', reason: 'Not A Label!', action: 'retry', ts: at('D1', '10:00') }),
      J({ event: 'launch_failed', job: 'RQ-BADACTION', reason: 'provider_unavailable', action: 'maybe', ts: at('D1', '10:00') }),
      J({ event: 'launch_failed', job: 'RQ-NOACTION', reason: 'provider_unavailable', ts: at('D1', '10:00') }),
      // Non-launch_failed events never count, even carrying a reason.
      J({ event: 'launch_terminal', job: 'RQ-T', reason: 'launcher-exited', ts: at('D1', '10:00') }),
      J({ event: 'finish', job: 'RQ-F', reason: 'provider_unavailable', action: 'retry', ts: at('D1', '10:00') }),
      // Unplaceable or out-of-window stamps never count.
      failRow('RQ-NOTS', 'not a date'),
      failRow('RQ-FUTURE', '2026-11-25T10:00:00.000Z'),
      failRow('RQ-OLD', '2026-11-01T10:00:00.000Z'),
      'not json at all',
    ].join('\n'), NOW_MS, 48 * HOUR);
    expect(cells).toEqual([]);
  });

  it('accepts the alias event-name spellings the dialect shares', () => {
    const cells = foldLaunchRetryCells([
      J({ type: 'launch_failed', job: 'RQ-T', reason: 'provider_unavailable', action: 'retry', ts: at('D2', '10:00') }),
      failRow('RQ-E', at('D1', '09:00')),
      failRow('RQ-E2', at('D0', '08:00')),
    ].join('\n'), NOW_MS, 168 * HOUR);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.jobs).toBe(3);
  });
});

describe('launchRetryBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'launch-retry-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, ledger?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (ledger !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }

  it('emits one give-up item for a recurring terminal-verdict cell and validates it', async () => {
    const dir = await runsDir('runs-hit', [
      failRow('RQ-W1', ago(50), { action: 'give_up', reason: 'authentication', failureClass: 'permanent' }),
      failRow('RQ-W2', ago(30), { action: 'give_up', reason: 'authentication', failureClass: 'permanent', lane: 'claude' }),
      failRow('RQ-W3', ago(10), { action: 'give_up', reason: 'authentication', failureClass: 'permanent' }),
      failRow('RQ-OTHER', ago(5)),
      J({ event: 'finish', job: 'RQ-F', lane: 'codex', ts: ago(5) }),
    ]);
    const items = await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'launch-retries' });
    expect(item!.id).toMatch(/^fleet-launch-give-up-[0-9a-f]{16}$/);
    expect(item!.title).toContain('authentication');
    expect(item!.title).toContain('giving up');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('RQ-W1');
    expect(item!.prompt).toContain('authentication');
    expect(item!.prompt).toContain('launch_failed');
    expect(item!.prompt).toContain('launch-retries.json');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits one item per recurring (kind, reason) cell', async () => {
    const dir = await runsDir('runs-cells', [
      failRow('RQ-A1', ago(50), { reason: 'local_backend_unavailable' }),
      failRow('RQ-A2', ago(30), { reason: 'local_backend_unavailable' }),
      failRow('RQ-A3', ago(10), { reason: 'local_backend_unavailable' }),
      failRow('RQ-B1', ago(49), { reason: 'resource_exhausted' }),
      failRow('RQ-B2', ago(29), { reason: 'resource_exhausted' }),
      failRow('RQ-B3', ago(9), { reason: 'resource_exhausted' }),
      failRow('RQ-C1', ago(48), { action: 'give_up', reason: 'launch_timeout', attempt: 3 }),
      failRow('RQ-C2', ago(28), { action: 'give_up', reason: 'launch_timeout', attempt: 3 }),
      failRow('RQ-C3', ago(8), { action: 'give_up', reason: 'launch_timeout', attempt: 3 }),
    ]);
    const items = await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    const prompts = items.map((i) => i.prompt).join('\n');
    expect(prompts).toContain('local_backend_unavailable');
    expect(prompts).toContain('resource_exhausted');
    expect(prompts).toContain('launch_timeout');
    const giveUp = items.find((i) => i.id.startsWith('fleet-launch-give-up-'))!;
    expect(giveUp.title).toContain('giving up');
    expect(giveUp.prompt).toContain('ready.tsv');
    const retry = items.find((i) => i.id.startsWith('fleet-launch-retry-'))!;
    expect(retry.prompt).toContain('retry budget');
  });

  it('emits nothing below the recurring bars of distinct jobs and days', async () => {
    // Three rows but only two distinct jobs.
    const dup = await runsDir('runs-dup', [
      failRow('RQ-D1', ago(50)), failRow('RQ-D1', ago(30)), failRow('RQ-D2', ago(10)),
    ]);
    expect(await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: dup, now: new Date(NOW) })).toEqual([]);
    // Three distinct jobs but all inside one UTC day: anchor `now` at UTC
    // noon and stamp every row inside that same date.
    const day = '2026-11-20';
    const noon = new Date(`${day}T12:00:00.000Z`);
    const sameDay = await runsDir('runs-sameday', [
      failRow('RQ-S1', `${day}T06:00:00.000Z`),
      failRow('RQ-S2', `${day}T07:00:00.000Z`),
      failRow('RQ-S3', `${day}T08:00:00.000Z`),
    ]);
    expect(await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: sameDay, now: noon })).toEqual([]);
    expect(LAUNCH_RETRY_MIN_JOBS).toBeGreaterThanOrEqual(3);
    expect(LAUNCH_RETRY_MIN_DAYS).toBeGreaterThanOrEqual(2);
  });

  it('emits nothing for a missing ledger or another repository', async () => {
    const empty = await runsDir('runs-empty');
    expect(await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW) })).toEqual([]);
    expect(await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: new Date(NOW) })).toEqual([]);

    const dir = await runsDir('runs-repo', [
      failRow('RQ-P1', ago(50)), failRow('RQ-P2', ago(30)), failRow('RQ-P3', ago(10)),
    ]);
    expect(await launchRetryBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: new Date(NOW) })).toEqual([]);
    expect(await launchRetryBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: new Date(NOW) })).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', [
      failRow('RQ-T1', ago(50)), failRow('RQ-T2', ago(30)), failRow('RQ-T3', ago(10)),
    ]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) };
    const first = await launchRetryBacklogItems(opts);
    const second = await launchRetryBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('states a truncated tail as a lower bound in the prompt', async () => {
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'),
      'x'.repeat(32 * 1024) + '\n' + [
        failRow('RQ-U1', ago(50)), failRow('RQ-U2', ago(30)), failRow('RQ-U3', ago(10)),
      ].join('\n') + '\n');
    const items = await launchRetryBacklogItems({
      repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW), ledgerLimit: 16 * 1024,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('honours the item limit', async () => {
    const dir = await runsDir('runs-limit', [
      failRow('RQ-A1', ago(50), { reason: 'local_backend_unavailable' }), failRow('RQ-A2', ago(30), { reason: 'local_backend_unavailable' }), failRow('RQ-A3', ago(10), { reason: 'local_backend_unavailable' }),
      failRow('RQ-B1', ago(49), { reason: 'resource_exhausted' }), failRow('RQ-B2', ago(29), { reason: 'resource_exhausted' }), failRow('RQ-B3', ago(9), { reason: 'resource_exhausted' }),
      failRow('RQ-C1', ago(48), { reason: 'provider_unavailable' }), failRow('RQ-C2', ago(28), { reason: 'provider_unavailable' }), failRow('RQ-C3', ago(8), { reason: 'provider_unavailable' }),
    ]);
    const all = await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(all).toHaveLength(3);
    const limited = await launchRetryBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW), limit: 1 });
    expect(limited).toHaveLength(1);
    expect(LAUNCH_RETRY_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends launch-retry items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), [
      failRow('RQ-D1', ago(50)), failRow('RQ-D2', ago(30)), failRow('RQ-D3', ago(10)),
    ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const retryItems = first.items.filter((i) => i.id.startsWith('fleet-launch-'));
    expect(retryItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(retryItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-launch-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-launch-'))).toHaveLength(1);
  });
});
