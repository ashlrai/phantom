/**
 * Contract for the jobs-ledger row accessors in src/core/fleet/jobs-ledger-dialect.ts.
 *
 * metrics/jobs.jsonl carries rows from dispatchd, the metrics-outcomes
 * reconciler, node-pool producers and eval/batcher writers, each spelling the
 * same facts differently. Every fleet report that counts merges, empties or
 * prechecks reads rows through these helpers, so these cases pin how each
 * dialect resolves.
 */
import { describe, expect, it } from 'vitest';
import {
  isNodePoolLedgerRow,
  isPrecheckSkipRow,
  ledgerEventTs,
  ledgerJobId,
  ledgerLifecycleEvent,
  ledgerOutcomeState,
  ledgerRowOutcome,
  NODE_RUNNER_SCHEMA,
  SESSION_POOL_SCHEMA,
} from '../src/core/fleet/jobs-ledger-dialect.js';
import { ledgerJobId as emptyCauseLedgerJobId } from '../src/core/fleet/empty-cause.js';

const RECONCILER = 'metrics-outcomes-reconciler';

describe('ledgerJobId', () => {
  it('reads job|job_id|jobId|id in that order, trimming and skipping blanks', () => {
    expect(ledgerJobId({ job: ' RQ-A ', jobId: 'RQ-B' })).toBe('RQ-A');
    expect(ledgerJobId({ job: '  ', job_id: 'RQ-C' })).toBe('RQ-C');
    expect(ledgerJobId({ job: 7, jobId: 'RQ-D' })).toBe('RQ-D');
    expect(ledgerJobId({ id: 'RQ-E' })).toBe('RQ-E');
    expect(ledgerJobId({ event: 'launch' })).toBeNull();
  });

  it('is the same accessor empty-cause exports', () => {
    expect(ledgerJobId).toBe(emptyCauseLedgerJobId);
  });
});

describe('ledgerLifecycleEvent', () => {
  it('prefers the named event across event|type|kind, lowercased, with published folded to publish', () => {
    expect(ledgerLifecycleEvent({ event: 'Launch' }, 'MERGED')).toBe('launch');
    expect(ledgerLifecycleEvent({ type: 'PUBLISHED' }, null)).toBe('publish');
    expect(ledgerLifecycleEvent({ kind: 'outcome' }, null)).toBe('outcome');
  });

  it('infers publish from PUBLISHED and outcome from a resolved phase on eventless rows', () => {
    expect(ledgerLifecycleEvent({}, 'PUBLISHED')).toBe('publish');
    for (const phase of ['MERGED', 'CLOSED', 'OPEN']) expect(ledgerLifecycleEvent({}, phase)).toBe('outcome');
    expect(ledgerLifecycleEvent({}, 'RUNNING')).toBeNull();
    expect(ledgerLifecycleEvent({}, null)).toBeNull();
  });
});

describe('ledgerEventTs', () => {
  const ts = '2026-12-01T00:00:00Z';
  const mergedAt = '2026-12-02T00:00:00Z';
  const closedAt = '2026-12-03T00:00:00Z';

  it('takes the first parseable stamp in dialect order', () => {
    expect(ledgerEventTs({ ts: 'garbage', at: ts, mergedAt }, null)).toBe(Date.parse(ts));
    expect(ledgerEventTs({ updatedAt: closedAt }, 'OPEN')).toBe(Date.parse(closedAt));
    expect(ledgerEventTs({ ts: 12345 }, null)).toBeNull();
  });

  it('prefers mergedAt for MERGED and closedAt for CLOSED', () => {
    const row = { ts, mergedAt, closedAt };
    expect(ledgerEventTs(row, 'MERGED')).toBe(Date.parse(mergedAt));
    expect(ledgerEventTs(row, 'CLOSED')).toBe(Date.parse(closedAt));
    expect(ledgerEventTs(row, null)).toBe(Date.parse(ts));
  });

  it('falls back to the rest of the dialect when the preferred stamp is missing', () => {
    expect(ledgerEventTs({ ts }, 'MERGED')).toBe(Date.parse(ts));
  });

  it('reads dispatchd shell stamps with a space separator and +HHMM offset', () => {
    expect(ledgerEventTs({ ts: '2026-12-01 05:00:00+0500' }, null)).toBe(Date.parse(ts));
  });
});

describe('isNodePoolLedgerRow', () => {
  it('matches only the two node-pool producer schemas', () => {
    expect(isNodePoolLedgerRow({ schema: SESSION_POOL_SCHEMA, event: 'launch' })).toBe(true);
    expect(isNodePoolLedgerRow({ schema: NODE_RUNNER_SCHEMA })).toBe(true);
    expect(isNodePoolLedgerRow({ schema: 'fleet.other.v1', event: 'launch' })).toBe(false);
    expect(isNodePoolLedgerRow({ event: 'launch', job: 'RQ-A' })).toBe(false);
  });
});

describe('isPrecheckSkipRow', () => {
  it('counts precheck_skip rows and skipped_empty rows that carry a numeric gate code', () => {
    expect(isPrecheckSkipRow({ event: 'precheck_skip' })).toBe(true);
    expect(isPrecheckSkipRow({ type: 'PRECHECK_SKIP' })).toBe(true);
    expect(isPrecheckSkipRow({ event: 'skipped_empty', code: 3 })).toBe(true);
  });

  it('leaves out the empty gate reason decline, dry runs and other events', () => {
    expect(isPrecheckSkipRow({ event: 'skipped_empty', reason: 'empty' })).toBe(false);
    expect(isPrecheckSkipRow({ event: 'skipped_empty', code: '3' })).toBe(false);
    expect(isPrecheckSkipRow({ event: 'skipped_empty', code: Number.NaN })).toBe(false);
    expect(isPrecheckSkipRow({ event: 'precheck_skip', applied: false })).toBe(false);
    expect(isPrecheckSkipRow({ event: 'precheck_parked', code: 13 })).toBe(false);
    expect(isPrecheckSkipRow({})).toBe(false);
  });
});

describe('ledgerOutcomeState', () => {
  it('reads merged:true and a merged event as MERGED on any row', () => {
    expect(ledgerOutcomeState({ merged: true }, 'launch', null)).toBe('MERGED');
    expect(ledgerOutcomeState({}, 'merged', 'OPEN')).toBe('MERGED');
  });

  it('reads a closed event as its phase, or CLOSED without one', () => {
    expect(ledgerOutcomeState({}, 'closed', null)).toBe('CLOSED');
    expect(ledgerOutcomeState({}, 'closed', 'MERGED')).toBe('MERGED');
  });

  it('returns the phase for outcome-bearing events and null when the phase is missing', () => {
    for (const event of ['outcome', 'result', 'resolved', 'resolution']) {
      expect(ledgerOutcomeState({}, event, 'CLOSED')).toBe('CLOSED');
      expect(ledgerOutcomeState({}, event, null)).toBeNull();
    }
  });

  it('accepts a terminal phase on a publish event only from the reconciler', () => {
    expect(ledgerOutcomeState({ source: RECONCILER }, 'publish', 'MERGED')).toBe('MERGED');
    expect(ledgerOutcomeState({ source: RECONCILER }, 'publish', 'OPEN')).toBeNull();
    expect(ledgerOutcomeState({}, 'publish', 'MERGED')).toBeNull();
    expect(ledgerOutcomeState({}, 'launch', 'MERGED')).toBeNull();
    expect(ledgerOutcomeState({}, null, null)).toBeNull();
  });
});

describe('ledgerRowOutcome', () => {
  it('resolves eventless rows from their phase across the dialect fields', () => {
    expect(ledgerRowOutcome({ job: 'RQ-A', phase: 'merged' })).toBe('MERGED');
    expect(ledgerRowOutcome({ job: 'RQ-A', state: 'closed' })).toBe('CLOSED');
    expect(ledgerRowOutcome({ job: 'RQ-A', conclusion: 'open' })).toBe('OPEN');
    expect(ledgerRowOutcome({ job: 'RQ-A' })).toBeNull();
  });

  it("prefers a reconciler's terminal outcome over the copied publish state", () => {
    expect(ledgerRowOutcome({ source: RECONCILER, event: 'publish', phase: 'OPEN', outcome: 'merged' })).toBe('MERGED');
    expect(ledgerRowOutcome({ source: RECONCILER, event: 'publish', status: 'closed' })).toBe('CLOSED');
    expect(ledgerRowOutcome({ source: RECONCILER, event: 'publish', outcome: 'open' })).toBeNull();
  });

  it('keeps a plain publish row with a terminal phase as a claim, not a verdict', () => {
    expect(ledgerRowOutcome({ event: 'published', phase: 'MERGED' })).toBeNull();
    expect(ledgerRowOutcome({ event: 'publish', merged: true })).toBe('MERGED');
  });

  it('keeps a phase-less outcome event null so it cannot overwrite an earlier verdict', () => {
    expect(ledgerRowOutcome({ event: 'outcome', job: 'RQ-A' })).toBeNull();
  });
});
