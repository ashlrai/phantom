import { describe, expect, it, vi } from 'vitest';
import {
  PROPOSAL_FUNNEL_DOMINANT_MIN_ATTEMPTS,
  PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT,
  PROPOSAL_FUNNEL_EVENT_LIMIT,
  PROPOSAL_FUNNEL_WINDOW_MS,
  proposalFunnelBacklogItems,
} from '../src/core/improve/proposal-funnel-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { buildProposalFunnelObservability } from '../src/core/fleet/proposal-funnel-observability.js';
import {
  dispatchProductionRunStatusForOutcome,
  type DispatchProductionEvent,
  type DispatchProductionEventsReadResult,
} from '../src/core/fleet/dispatch-production-ledger.js';

vi.mock('../src/core/improve/proposal-funnel-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/proposal-funnel-backlog.js')>();
  return { ...actual, proposalFunnelBacklogItems: vi.fn(actual.proposalFunnelBacklogItems) };
});

const feedMock = vi.mocked(proposalFunnelBacklogItems);

const REPO = 'ashlrai/phantom';

function attemptIdFor(seed: number): string {
  return `attempt-00000000-0000-4000-8000-${seed.toString(16).padStart(12, '0')}`;
}

function event(
  seed: number,
  outcome: DispatchProductionEvent['outcome'],
  overrides: Partial<DispatchProductionEvent> = {},
): DispatchProductionEvent {
  const attemptId = attemptIdFor(seed);
  const runId = `run-${seed}`;
  const proposalBlocked = outcome === 'gate-blocked' || outcome === 'proposal-capture-error';
  return {
    schemaVersion: 1,
    ts: '2026-07-31T00:00:00.000Z',
    itemId: `item-${seed}`,
    source: 'goal',
    repo: '/private/repo',
    title: 't',
    backend: 'local-coder',
    tier: 'mid',
    assignedBy: 'daemon',
    routeReason: 'r',
    outcome,
    proposalCreated: outcome === 'proposal-created',
    attemptId,
    runId,
    trajectoryId: `run:${attemptId}`,
    spentUsd: 0,
    basis: 'run-proposal-outcome',
    runEventSummary: {
      runId,
      status: dispatchProductionRunStatusForOutcome(outcome),
      outcome,
      proposalCreated: outcome === 'proposal-created',
      costUsd: 0,
      actionCounts: {
        proposalCreated: outcome === 'proposal-created' ? 1 : 0,
        proposalBlocked: proposalBlocked ? 1 : 0,
        proposalDisabled: outcome === 'proposal-disabled' ? 1 : 0,
      },
    },
    ...overrides,
  };
}

function readResult(
  events: DispatchProductionEvent[],
  overrides: Partial<DispatchProductionEventsReadResult> = {},
): DispatchProductionEventsReadResult {
  return {
    events,
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: 1,
    datedFilesRead: 1,
    looseFilesRead: 0,
    bytesRead: 10_000,
    rowsScanned: events.length + 2,
    invalidRows: 0,
    unreadableFiles: 0,
    ...overrides,
  };
}

/** `count` gate-blocked attempts plus `created` proposal-created attempts — a dominant blocker over the bars. */
function dominantRead(gateBlocked: number, created: number): DispatchProductionEventsReadResult {
  const events: DispatchProductionEvent[] = [];
  for (let i = 0; i < gateBlocked; i++) events.push(event(1000 + i, 'gate-blocked'));
  for (let i = 0; i < created; i++) events.push(event(2000 + i, 'proposal-created'));
  return readResult(events);
}

describe('proposalFunnelBacklogItems withheld states', () => {
  it('emits a degraded-source item quoting the recorded read counters', async () => {
    const items = await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => readResult([], {
        sourceState: 'degraded',
        complete: false,
        stopReasons: ['io-error'],
        unreadableFiles: 1,
        invalidRows: 3,
        rowsScanned: 40,
      }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^proposal-funnel-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('degraded');
    expect(items[0]!.title).toContain('io-error');
    expect(items[0]!.area).toBe('proposal-funnel');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('invalidRows 3');
    expect(items[0]!.prompt).toContain('unreadableFiles 1');
    expect(items[0]!.prompt).toContain('proposalFunnel');
    expect(items[0]!.prompt).toContain('dispatch-production');
  });

  it('stays quiet on the clean missing and insufficient-sample verdicts', async () => {
    expect(await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => readResult([], { sourceState: 'missing', sourcePresent: false }),
    })).toEqual([]);
    // A healthy read with zero canonical attempts is the idle-window verdict.
    expect(await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => readResult([event(1, 'cancelled')]),
    })).toEqual([]);
  });

  it('emits a sample-limit item when events exceed the display bound', async () => {
    const events = Array.from({ length: 5 }, (_, i) => event(3000 + i, 'gate-blocked'));
    const items = await proposalFunnelBacklogItems({
      repo: REPO,
      eventLimit: 3,
      read: () => readResult(events),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('5 dispatch events');
    expect(items[0]!.title).toContain('3-event');
    // The sample block's observedEvents is the sampled slice (capped at the
    // bound); the honest overflow count is the read's own event count.
    expect(items[0]!.prompt).toContain('returned 5 events');
    expect(items[0]!.prompt).toContain('eventLimit 3');
  });

  it('reports discovery overflow as a lower bound without claiming it was the status verdict', async () => {
    const events = Array.from({ length: 5 }, (_, i) => event(4000 + i, 'gate-blocked'));
    const capReason = { sourceState: 'degraded', complete: false, stopReasons: ['event-limit'] } as const;
    const statusRead = readResult(events.slice(0, 3), { ...capReason, stopReasons: ['event-limit'] });
    const status = buildProposalFunnelObservability({
      events: statusRead.events, sourceQuality: statusRead, windowMs: PROPOSAL_FUNNEL_WINDOW_MS, eventLimit: 3,
    });
    expect(status.withheldReason).toBe('source-degraded');
    const items = await proposalFunnelBacklogItems({
      repo: REPO, eventLimit: 3,
      read: () => readResult(events, { ...capReason, stopReasons: ['event-limit'] }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('separate discovery read returned at least 5 events');
    expect(items[0]!.prompt).toContain('not the `proposalFunnel` snapshot');
    expect(items[0]!.prompt).toContain('status reads under its own');
  });

  it('emits an identity-unavailable item quoting the invalid count', async () => {
    const items = await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => readResult([
        event(1, 'proposal-created'),
        event(2, 'gate-blocked', { trajectoryId: 'not-a-run-trajectory' }),
      ]),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('attempt identity');
    expect(items[0]!.prompt).toContain('invalidAttemptIdentities 1');
    expect(items[0]!.prompt).toContain('canonical attempt identity');
  });

  it('emits an identity-conflict item quoting the conflict count', async () => {
    const shared = attemptIdFor(42);
    const items = await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => readResult([
        event(1, 'proposal-created', { attemptId: shared, trajectoryId: `run:${shared}` }),
        event(2, 'gate-blocked', { attemptId: shared, trajectoryId: `run:${shared}` }),
      ]),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('conflicting semantic signatures');
    expect(items[0]!.prompt).toContain('conflictingAttemptIdentities 1');
  });
});

describe('proposalFunnelBacklogItems observational state', () => {
  it('emits a dominant-blocker item at the recurring bars', async () => {
    const items = await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT, 6),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^proposal-funnel-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('gate blocks');
    expect(items[0]!.title).toContain(`${PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT} of ${PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT + 6}`);
    expect(items[0]!.area).toBe('proposal-funnel');
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('inspect-verification-gates');
    expect(items[0]!.prompt).toContain('gate-blocked');
    expect(items[0]!.prompt).toContain('dispatch-production-backlog');
  });

  it('stays quiet below each recurring bar', async () => {
    // Too few canonical attempts.
    expect(await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT, 1),
    })).toEqual([]);
    // Dominant count below the absolute bar (9 attempts, 7 blocked = 78% but < 8).
    expect(await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT - 1, 5),
    })).toEqual([]);
    // Rate below the majority bar (14 attempts, 6 blocked + 8 created = 43%).
    expect(await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(6, 8),
    })).toEqual([]);
    // No blocker class at all: every attempt produced a proposal.
    expect(await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(0, PROPOSAL_FUNNEL_DOMINANT_MIN_ATTEMPTS + 4),
    })).toEqual([]);
  });

  it('emits only for the fleet repository and keeps ids stable across shifted counts', async () => {
    const populated = () => dominantRead(PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT, 6);
    expect(await proposalFunnelBacklogItems({ repo: 'someone/else', read: populated })).toEqual([]);
    expect(await proposalFunnelBacklogItems({ repo: 'someone/phantom', read: populated })).toEqual([]);
    const items = await proposalFunnelBacklogItems({ repo: REPO, read: populated });
    for (const alias of [' Phantom ', 'ASHLRAI/PHANTOM']) {
      expect((await proposalFunnelBacklogItems({ repo: alias, read: populated })).map((item) => item.id))
        .toEqual(items.map((item) => item.id));
    }
    const shifted = await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT + 1, 6),
    });
    expect(shifted[0]!.id).toBe(items[0]!.id);
    const capped = await proposalFunnelBacklogItems({ repo: REPO, read: populated, limit: 1 });
    expect(capped).toHaveLength(1);
  });
});

describe('proposalFunnelBacklogItems bounds', () => {
  it('mirrors the fleet-status window and event bound by default', async () => {
    expect(PROPOSAL_FUNNEL_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(PROPOSAL_FUNNEL_EVENT_LIMIT).toBe(1_200);
    // Exactly at the display bound the funnel still observes.
    const atBound = await proposalFunnelBacklogItems({
      repo: REPO,
      read: () => dominantRead(0, 3),
    });
    expect(atBound).toEqual([]);
  });
});

describe('discoverBacklog wiring [improve-proposal-funnel-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('runs the feed during discovery with the fleet repo', async () => {
    feedMock.mockClear();
    await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
  });
});
