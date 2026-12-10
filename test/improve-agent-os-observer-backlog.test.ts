import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_OS_OBSERVER_ORPHAN_GRACE_MS,
  AGENT_OS_OBSERVER_WINDOW_HOURS,
  agentOsObserverBacklogItems,
  agentOsObserverCells,
} from '../src/core/improve/agent-os-observer-backlog.js';
import type {
  AgentOsObserverAttemptReadResultV1,
  AgentOsObserverAttemptReceiptV1,
  AgentOsObserverTerminalOutcomeV1,
} from '../src/core/vision/agent-os-observer-attempt-store.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const DAY_MS = 24 * 60 * 60 * 1_000;
const REPO = 'ashlrai/phantom';

function receipt(overrides: Partial<AgentOsObserverAttemptReceiptV1> = {}): AgentOsObserverAttemptReceiptV1 {
  return {
    schemaVersion: 1,
    protocol: 'agent-os-observer-attempt-v1',
    recordType: 'agent-os-observer-attempt',
    authority: 'observation-only',
    effectAuthority: 'none',
    planningAuthority: false,
    executionAuthority: false,
    proposalAuthority: false,
    mergeAuthority: false,
    releaseAuthority: false,
    deployAuthority: false,
    publicationAuthority: false,
    externalMutationAuthority: false,
    learningAuthority: false,
    policyEligible: false,
    sameUserTamperResistant: false,
    rollbackProtected: false,
    historicalAuthority: false,
    attestationAuthority: 'host-shared-hmac',
    verifierIsolated: false,
    attemptId: 'attempt-1',
    transitionOrdinal: 2,
    phase: 'terminal',
    terminalOutcome: 'completed',
    initiatingTickDigest: 'a'.repeat(64),
    initiatingTickAt: iso(NOW_MS - 3_600_000),
    bundleDigest: 'b'.repeat(64),
    snapshotDigest: 'c'.repeat(64),
    snapshotEnvelopeDigest: 'd'.repeat(64),
    snapshotEnvelopeSequence: 1,
    startedAt: iso(NOW_MS - 3_500_000),
    deadlineAt: iso(NOW_MS - 3_400_000),
    completedAt: iso(NOW_MS - 3_300_000),
    previousReceiptDigest: 'e'.repeat(64),
    receiptDigest: 'f'.repeat(64),
    attestation: 'g'.repeat(64),
    ...overrides,
  };
}

function startReceipt(attemptId: string, startedAtMs: number, deadlineAtMs: number): AgentOsObserverAttemptReceiptV1 {
  return receipt({
    attemptId,
    transitionOrdinal: 1,
    phase: 'started',
    terminalOutcome: null,
    completedAt: null,
    snapshotDigest: null,
    snapshotEnvelopeDigest: null,
    snapshotEnvelopeSequence: null,
    startedAt: iso(startedAtMs),
    deadlineAt: iso(deadlineAtMs),
  });
}

function terminalReceipt(
  attemptId: string,
  outcome: AgentOsObserverTerminalOutcomeV1,
  completedAtMs: number,
): AgentOsObserverAttemptReceiptV1 {
  return receipt({
    attemptId,
    transitionOrdinal: 2,
    phase: 'terminal',
    terminalOutcome: outcome,
    completedAt: iso(completedAtMs),
    startedAt: iso(completedAtMs - 60_000),
    deadlineAt: iso(completedAtMs - 30_000),
    initiatingTickAt: iso(completedAtMs - 120_000),
  });
}

function readResult(overrides: Partial<AgentOsObserverAttemptReadResultV1> = {}): AgentOsObserverAttemptReadResultV1 {
  return {
    records: [],
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: 0,
    bytesRead: 0,
    invalidFiles: 0,
    limitExceeded: false,
    capacityExhausted: false,
    authority: 'observation-only',
    effectAuthority: 'none',
    ...overrides,
  };
}

const clean = () => ({ readAttempts: () => readResult() });

describe('agentOsObserverCells — store health', () => {
  it('emits store-degraded only over a present store', () => {
    const degraded = agentOsObserverCells(readResult({
      sourceState: 'degraded',
      sourcePresent: true,
      complete: false,
      stopReasons: ['invalid-file', 'transition-fork'],
    }), NOW_MS);
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toMatchObject({ kind: 'store-degraded' });
    expect(degraded[0]!.key).toBe('invalid-file+transition-fork');
    expect(degraded[0]!.detail).toContain('transition-fork');

    // Degraded before the store could be examined (absent provenance
    // key, unsafe anchor) is unverifiable — unknown stays quiet.
    expect(agentOsObserverCells(readResult({
      sourceState: 'degraded',
      sourcePresent: false,
      complete: false,
      stopReasons: ['key-unavailable'],
    }), NOW_MS)).toEqual([]);
  });

  it('emits nothing for missing or healthy reads', () => {
    expect(agentOsObserverCells(readResult({ sourceState: 'missing', sourcePresent: false }), NOW_MS)).toEqual([]);
    expect(agentOsObserverCells(readResult(), NOW_MS)).toEqual([]);
  });

  it('emits capacity-exhausted when the record bound is full', () => {
    const cells = agentOsObserverCells(readResult({ capacityExhausted: true }), NOW_MS);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'capacity-exhausted', key: 'capacity-exhausted' });
  });
});

describe('agentOsObserverCells — terminal outcomes', () => {
  it('never emits for the success outcomes alone', () => {
    const records = [
      terminalReceipt('a1', 'completed', NOW_MS - 100_000),
      terminalReceipt('a2', 'replayed', NOW_MS - 50_000),
    ];
    expect(agentOsObserverCells(readResult({ records }), NOW_MS)).toEqual([]);
  });

  it('emits a fresh adverse outcome when it is the newest terminal inside 24h', () => {
    const records = [
      terminalReceipt('a1', 'completed', NOW_MS - 2 * DAY_MS),
      terminalReceipt('a2', 'deadline-before-commit', NOW_MS - 3_600_000),
    ];
    const cells = agentOsObserverCells(readResult({ records }), NOW_MS);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'outcome', key: 'deadline-before-commit', count: 1 });
  });

  it('suppresses the fresh bar when a later terminal succeeded', () => {
    const records = [
      terminalReceipt('a1', 'deadline-before-commit', NOW_MS - 7_200_000),
      terminalReceipt('a2', 'completed', NOW_MS - 3_600_000),
    ];
    expect(agentOsObserverCells(readResult({ records }), NOW_MS)).toEqual([]);
  });

  it('emits recurring adverse outcomes across the day bar', () => {
    // Three same-outcome terminals on three distinct UTC days — below
    // the fresh bar only via age, so recurrence is what carries it.
    const records = [
      terminalReceipt('a1', 'append-failed', NOW_MS - 5 * DAY_MS),
      terminalReceipt('a2', 'append-failed', NOW_MS - 3 * DAY_MS),
      terminalReceipt('a3', 'append-failed', NOW_MS - 30 * 3_600_000),
      terminalReceipt('a4', 'completed', NOW_MS - 20 * 3_600_000),
    ];
    const cells = agentOsObserverCells(readResult({ records }), NOW_MS);
    const outcome = cells.filter((c) => c.kind === 'outcome');
    expect(outcome).toHaveLength(1);
    expect(outcome[0]).toMatchObject({ key: 'append-failed', count: 3, days: 3 });
  });

  it('stays quiet on same-day bursts and sub-threshold counts', () => {
    // Same-day burst: three failures but one UTC day — and a newer
    // success keeps the fresh bar suppressed.
    const sameDay = [
      ...[0, 1, 2].map((i) =>
        terminalReceipt(`a${i}`, 'source-invalid', NOW_MS - (10 - i) * 3_600_000)),
      terminalReceipt('ok', 'completed', NOW_MS - 3_600_000),
    ];
    expect(agentOsObserverCells(readResult({ records: sameDay }), NOW_MS)
      .filter((c) => c.kind === 'outcome')).toEqual([]);

    // Sub-threshold count across days, again behind a newer success.
    const twoDays = [
      terminalReceipt('a1', 'source-invalid', NOW_MS - 3 * DAY_MS),
      terminalReceipt('a2', 'source-invalid', NOW_MS - DAY_MS - 3_600_000),
      terminalReceipt('ok', 'completed', NOW_MS - 3_600_000),
    ];
    expect(agentOsObserverCells(readResult({ records: twoDays }), NOW_MS)
      .filter((c) => c.kind === 'outcome')).toEqual([]);
  });

  it('ignores out-of-window, future-skewed and untimed terminals', () => {
    const records = [
      terminalReceipt('old', 'append-failed', NOW_MS - AGENT_OS_OBSERVER_WINDOW_HOURS * 3_600_000 - DAY_MS),
      terminalReceipt('future', 'append-failed', NOW_MS + 120_000),
      receipt({ attemptId: 'bad', phase: 'terminal', transitionOrdinal: 2, terminalOutcome: 'append-failed', completedAt: null }),
    ];
    expect(agentOsObserverCells(readResult({ records }), NOW_MS)).toEqual([]);
  });

  it('marks cells lowerBound when the read was bounded', () => {
    const records = [terminalReceipt('a1', 'deadline-before-commit', NOW_MS - 3_600_000)];
    const cells = agentOsObserverCells(readResult({ records, limitExceeded: true, complete: false }), NOW_MS);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.lowerBound).toBe(true);
    expect(cells[0]!.detail).toContain('deadline-before-commit');
  });
});

describe('agentOsObserverCells — unresolved starts', () => {
  it('emits when enough past-deadline starts never gained a terminal', () => {
    const records = [0, 1, 2].map((i) =>
      startReceipt(`orphan-${i}`, NOW_MS - (i + 2) * DAY_MS, NOW_MS - (i + 2) * DAY_MS + 5_000));
    const cells = agentOsObserverCells(readResult({ records }), NOW_MS);
    const orphans = cells.filter((c) => c.kind === 'unresolved-starts');
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({ key: 'unresolved-starts', count: 3 });
  });

  it('never counts in-flight, terminated or out-of-window starts', () => {
    const records = [
      // In-flight: deadline still ahead.
      startReceipt('live', NOW_MS - 1_000, NOW_MS + 60_000),
      // Resolved: a terminal receipt exists for the same attemptId.
      startReceipt('done', NOW_MS - 2 * DAY_MS, NOW_MS - 2 * DAY_MS + 5_000),
      terminalReceipt('done', 'completed', NOW_MS - 2 * DAY_MS + 4_000),
      // Orphaned but outside the window.
      startReceipt('stale', NOW_MS - AGENT_OS_OBSERVER_WINDOW_HOURS * 3_600_000 - DAY_MS, NOW_MS - AGENT_OS_OBSERVER_WINDOW_HOURS * 3_600_000 - DAY_MS + 5_000),
      // Orphaned but inside the grace margin (deadline just passed).
      startReceipt('recent', NOW_MS - 1_000, NOW_MS - AGENT_OS_OBSERVER_ORPHAN_GRACE_MS + 1_000),
    ];
    expect(agentOsObserverCells(readResult({ records }), NOW_MS)
      .filter((c) => c.kind === 'unresolved-starts')).toEqual([]);
  });
});

describe('agentOsObserverBacklogItems', () => {
  it('emits a valid priority-3 item for the fleet repo only', async () => {
    const read = () => readResult({
      sourceState: 'degraded',
      sourcePresent: true,
      complete: false,
      stopReasons: ['invalid-file'],
    });
    const items = await agentOsObserverBacklogItems({ repo: REPO, readAttempts: read, nowMs: NOW_MS });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'agent-os-observer' });
    expect(item.id).toMatch(/^fleet-agent-os-observer-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('agent-os-observer-attempts-v1');
    expect(item.prompt).toContain('invalid-file');
    expect(item.prompt).toContain('no-change');
    expect(await agentOsObserverBacklogItems({
      repo: 'ashlrai/other', readAttempts: read, nowMs: NOW_MS,
    })).toEqual([]);
  });

  it('returns nothing for clean reads, reader throws, and derives stable ids', async () => {
    expect(await agentOsObserverBacklogItems({ repo: REPO, ...clean(), nowMs: NOW_MS })).toEqual([]);
    expect(await agentOsObserverBacklogItems({
      repo: REPO,
      readAttempts: () => { throw new Error('boom'); },
      nowMs: NOW_MS,
    })).toEqual([]);

    const degraded = () => readResult({ sourceState: 'degraded', sourcePresent: true, complete: false, stopReasons: ['io-error'] });
    const opts = { repo: REPO, readAttempts: degraded, nowMs: NOW_MS };
    const first = await agentOsObserverBacklogItems(opts);
    const second = await agentOsObserverBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});

describe('agentOsObserverBacklogItems — discovery integration', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-os-observer-backlog-'));
    savedHome = process.env['HOME'];
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('appends an outcome item through discovery and dedupes on refresh', async () => {
    process.env['HOME'] = home;
    // Mint the provenance key and write real attested receipts through
    // the store's own writers at the default layout the reader uses.
    const { loadOrCreateKey, loadExistingProvenanceKey } = await import('../src/core/foundry/provenance.js');
    loadOrCreateKey();
    const key = loadExistingProvenanceKey();
    expect(key).not.toBeNull();
    const ashlr = join(home, '.ashlr');
    const { beginAgentOsObserverAttemptV1, completeAgentOsObserverAttemptV1 } =
      await import('../src/core/vision/agent-os-observer-attempt-store.js');
    const deps = {
      anchorPath: ashlr,
      rootPath: join(ashlr, 'agent-os-observer-attempts-v1'),
      key: key!,
    };
    // Three adverse terminals across three distinct UTC days — the
    // recurring bar — plus a fresh newest adverse so freshness also holds.
    const outcomes: AgentOsObserverTerminalOutcomeV1[] = [
      'deadline-before-commit', 'deadline-before-commit', 'deadline-before-commit',
    ];
    const daysAgo = [3, 2, 1];
    for (let i = 0; i < outcomes.length; i += 1) {
      const completedMs = Date.now() - daysAgo[i]! * DAY_MS;
      const attemptId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      const startedAt = iso(completedMs - 120_000);
      const deadlineAt = iso(completedMs - 60_000);
      const completedAt = iso(completedMs);
      const start = {
        attemptId,
        initiatingTickDigest: 'a'.repeat(64),
        initiatingTickAt: startedAt,
        bundleDigest: 'b'.repeat(64),
        startedAt,
        deadlineAt,
      };
      expect(beginAgentOsObserverAttemptV1(start, deps).disposition).toBe('recorded');
      expect(completeAgentOsObserverAttemptV1({
        ...start,
        outcome: outcomes[i]!,
        snapshotDigest: null,
        snapshotEnvelopeDigest: null,
        snapshotEnvelopeSequence: null,
        completedAt,
      }, deps).disposition).toBe('recorded');
    }
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const landed = first.items.filter((i) => i.id.startsWith('fleet-agent-os-observer-'));
    expect(landed).toHaveLength(1);
    expect(landed[0]!.area).toBe('agent-os-observer');
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(landed)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-agent-os-observer-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-agent-os-observer-'))).toHaveLength(1);
  });
});
