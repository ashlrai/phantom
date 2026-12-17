import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  plainQueueText,
  QUEUE_STATUS_FRESH_MS,
  queueStatusFailureMessage,
  queueStatusFreshness,
  queueStatusFreshnessAt,
  readQueueStatusDocument,
  readQueueStatusReport,
  statusAdmitReason,
  statusCount,
  statusMaybeCount,
  statusRecord,
} from '../src/core/fleet/queue-status-read.js';

const STATUS_PATH = join('/runs', 'queue', 'status.json');
const enoent = () => Object.assign(new Error('gone'), { code: 'ENOENT' });

describe('readQueueStatusDocument', () => {
  it('returns the parsed document on success', async () => {
    await expect(readQueueStatusDocument(STATUS_PATH, async () => '{"a":1}'))
      .resolves.toEqual({ ok: true, status: { a: 1 } });
  });

  it('classifies ENOENT as missing and any other read failure as unreadable', async () => {
    await expect(readQueueStatusDocument(STATUS_PATH, async () => { throw enoent(); }))
      .resolves.toEqual({ ok: false, failure: 'missing' });
    await expect(readQueueStatusDocument(STATUS_PATH, async () => { throw new Error('EACCES secret'); }))
      .resolves.toEqual({ ok: false, failure: 'unreadable' });
  });

  it('classifies a JSON parse failure as invalid', async () => {
    await expect(readQueueStatusDocument(STATUS_PATH, async () => 'not json'))
      .resolves.toEqual({ ok: false, failure: 'invalid' });
    // A document that parses but is not a status object still reaches the
    // caller's projection, which classifies it — see readQueueStatusReport.
    await expect(readQueueStatusDocument(STATUS_PATH, async () => 'null'))
      .resolves.toEqual({ ok: true, status: null });
  });
});

describe('readQueueStatusReport', () => {
  it('runs the projection on a parsed document, awaiting async projections', async () => {
    const report = await readQueueStatusReport(STATUS_PATH, async () => '{"a":1}', async status => {
      await Promise.resolve();
      return { doubled: (status as { a: number }).a * 2 };
    });
    expect(report).toEqual({ ok: true, report: { doubled: 2 } });
  });

  it('classifies a projection throw as invalid without echoing it', async () => {
    const report = await readQueueStatusReport(STATUS_PATH, async () => '{"a":1}', () => {
      throw new Error('Invalid status SECRET');
    });
    expect(report).toEqual({ ok: false, failure: 'invalid' });
    expect(JSON.stringify(report)).not.toContain('SECRET');
  });

  it('passes read failures through without running the projection', async () => {
    let projected = false;
    const report = await readQueueStatusReport(STATUS_PATH, async () => { throw enoent(); }, () => { projected = true; });
    expect(report).toEqual({ ok: false, failure: 'missing' });
    expect(projected).toBe(false);
  });
});

describe('queueStatusFailureMessage', () => {
  it('names the probed path and the no-fleet fix when the status is missing', () => {
    const message = queueStatusFailureMessage('phm fleet starved', STATUS_PATH, 'missing');
    expect(message).toContain(`No dispatcher status at ${STATUS_PATH}`);
    expect(message).toContain('phm fleet starved reads the local dispatcher');
    expect(message).toContain('run it on a node running the fleet');
    expect(message).toContain('set ASHLR_RUNS_DIR');
  });

  it('names the probed path for unreadable and invalid failures', () => {
    expect(queueStatusFailureMessage('phm fleet trim', STATUS_PATH, 'unreadable'))
      .toBe(`Cannot read queue status: ${STATUS_PATH} exists but cannot be read.`);
    expect(queueStatusFailureMessage('phm fleet trim', STATUS_PATH, 'invalid'))
      .toBe(`Cannot read queue status: ${STATUS_PATH} is not a valid dispatchd status document.`);
  });
});

describe('queueStatusFreshness', () => {
  const TICK = '2026-12-16T12:00:00.000Z';
  const tickMs = Date.parse(TICK);
  const status = { schema: 'dispatchd.status.v1', last_tick: TICK };

  it('is fresh from the tick through the two-minute window, inclusive', () => {
    expect(QUEUE_STATUS_FRESH_MS).toBe(120_000);
    expect(queueStatusFreshness(status, tickMs)).toEqual({ statusAsOf: TICK, statusFresh: true });
    expect(queueStatusFreshness(status, tickMs + QUEUE_STATUS_FRESH_MS).statusFresh).toBe(true);
    expect(queueStatusFreshness(status, tickMs + QUEUE_STATUS_FRESH_MS + 1).statusFresh).toBe(false);
  });

  it('is stale for a tick in the future, a foreign schema or a non-finite clock', () => {
    expect(queueStatusFreshness(status, tickMs - 1)).toEqual({ statusAsOf: TICK, statusFresh: false });
    expect(queueStatusFreshness({ ...status, schema: 'other.v1' }, tickMs)).toEqual({ statusAsOf: TICK, statusFresh: false });
    expect(queueStatusFreshness(status, Number.NaN).statusFresh).toBe(false);
    expect(queueStatusFreshness(status, Number.POSITIVE_INFINITY).statusFresh).toBe(false);
  });

  it('reports no tick time when last_tick is absent, unparseable or not a string', () => {
    const stale = { statusAsOf: null, statusFresh: false };
    expect(queueStatusFreshness({ schema: 'dispatchd.status.v1' }, tickMs)).toEqual(stale);
    expect(queueStatusFreshness({ ...status, last_tick: 'soon' }, tickMs)).toEqual(stale);
    expect(queueStatusFreshness({ ...status, last_tick: tickMs }, tickMs)).toEqual(stale);
    for (const notStatus of [null, undefined, 'text', 7, [status]]) {
      expect(queueStatusFreshness(notStatus, tickMs)).toEqual(stale);
    }
  });

  it('normalises the tick to ISO-8601', () => {
    expect(queueStatusFreshness({ ...status, last_tick: '2026-12-16T12:00:00Z' }, tickMs).statusAsOf).toBe(TICK);
  });

  it('leaves freshness unknown when the caller has no finite clock', () => {
    expect(queueStatusFreshnessAt(status, undefined)).toEqual({ statusAsOf: TICK, statusFresh: null });
    expect(queueStatusFreshnessAt(status, Number.NaN)).toEqual({ statusAsOf: TICK, statusFresh: null });
    expect(queueStatusFreshnessAt(status, Number.POSITIVE_INFINITY)).toEqual({ statusAsOf: TICK, statusFresh: null });
    expect(queueStatusFreshnessAt(status, tickMs + 1)).toEqual({ statusAsOf: TICK, statusFresh: true });
    expect(queueStatusFreshnessAt(status, tickMs + QUEUE_STATUS_FRESH_MS + 1)).toEqual({ statusAsOf: TICK, statusFresh: false });
  });
});

describe('status field readers', () => {
  it('statusRecord returns a plain object and refuses everything else', () => {
    const row = { running: 1 };
    expect(statusRecord(row)).toBe(row);
    for (const bad of [null, undefined, 0, '', 'lanes', [row]]) {
      expect(() => statusRecord(bad)).toThrow('Invalid status');
    }
  });

  it('statusCount accepts non-negative safe integers only', () => {
    expect(statusCount(0)).toBe(0);
    expect(statusCount(42)).toBe(42);
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '3', null, undefined]) {
      expect(() => statusCount(bad)).toThrow('Invalid count');
    }
  });

  it('statusMaybeCount answers null where statusCount would throw', () => {
    expect(statusMaybeCount(0)).toBe(0);
    expect(statusMaybeCount(8)).toBe(8);
    for (const bad of [-1, 1.5, Number.NaN, '3', null, undefined]) {
      expect(statusMaybeCount(bad)).toBeNull();
    }
  });

  it('plainQueueText replaces control characters with spaces and trims', () => {
    expect(plainQueueText('  claude\n')).toBe('claude');
    expect(plainQueueText('at_cap\u001b[31m red')).toBe('at_cap [31m red');
    expect(plainQueueText('a\u007fb\u0085c\u009fd\u2028e\u2029f')).toBe('a b c d e f');
    expect(plainQueueText('caf\u00e9 \u{1f600}')).toBe('caf\u00e9 \u{1f600}');
    expect(plainQueueText('\t\r\n')).toBe('');
  });

  it('statusAdmitReason is null when absent or blank and one plain line otherwise', () => {
    expect(statusAdmitReason(undefined)).toBeNull();
    expect(statusAdmitReason(null)).toBeNull();
    expect(statusAdmitReason(' \n ')).toBeNull();
    expect(statusAdmitReason('at_cap\nload high')).toBe('at_cap load high');
    expect(() => statusAdmitReason(7)).toThrow('Invalid admit reason');
  });
});
