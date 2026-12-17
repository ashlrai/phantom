import { describe, expect, it, vi } from 'vitest';
import {
  readDispatchProductionEventsDetailed,
  type DispatchProductionEvent,
  type DispatchProductionEventsReadResult,
} from '../src/core/fleet/dispatch-production-ledger.js';
import {
  readPolicyAssignmentReceipts,
  type PolicyAssignmentReceiptReadResult,
  type PolicyAssignmentReceiptV1,
} from '../src/core/learning/policy-assignment-receipts.js';
import {
  LEARNED_ROUTING_WINDOW_MS,
  learnedRoutingBacklogItems,
} from '../src/core/improve/learned-routing-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';

vi.mock('../src/core/improve/learned-routing-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/learned-routing-backlog.js')>();
  return { ...actual, learnedRoutingBacklogItems: vi.fn(actual.learnedRoutingBacklogItems) };
});

const feedMock = vi.mocked(learnedRoutingBacklogItems);

vi.mock('../src/core/learning/policy-assignment-receipts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/learning/policy-assignment-receipts.js')>();
  return { ...actual, readPolicyAssignmentReceipts: vi.fn(actual.readPolicyAssignmentReceipts) };
});

vi.mock('../src/core/fleet/dispatch-production-ledger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/dispatch-production-ledger.js')>();
  return { ...actual, readDispatchProductionEventsDetailed: vi.fn(actual.readDispatchProductionEventsDetailed) };
});

const receiptsReadMock = vi.mocked(readPolicyAssignmentReceipts);
const dispatchesReadMock = vi.mocked(readDispatchProductionEventsDetailed);

const REPO = 'ashlrai/phantom';
const NOW = new Date('2026-07-10T12:00:00.000Z');

function receipts(overrides: Partial<PolicyAssignmentReceiptReadResult> = {}): PolicyAssignmentReceiptReadResult {
  return {
    receipts: [],
    sourceState: 'missing',
    sourcePresent: false,
    complete: true,
    denominatorComplete: true,
    stopReasons: [],
    filesRead: 0,
    bytesRead: 0,
    invalidFiles: 0,
    limitExceeded: false,
    ...overrides,
  };
}

function dispatches(overrides: Partial<DispatchProductionEventsReadResult> = {}): DispatchProductionEventsReadResult {
  return {
    events: [],
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: 0,
    datedFilesRead: 0,
    looseFilesRead: 0,
    bytesRead: 0,
    rowsScanned: 0,
    invalidRows: 0,
    unreadableFiles: 0,
    ...overrides,
  };
}

function dispatchEvent(ts: string): DispatchProductionEvent {
  return { ts } as DispatchProductionEvent;
}

const inWindowDispatches = (): DispatchProductionEventsReadResult => dispatches({
  events: [
    dispatchEvent('2026-07-09T12:00:00.000Z'),
    dispatchEvent('2026-07-08T08:30:00.000Z'),
  ],
});

const healthyWithReceipts = (): PolicyAssignmentReceiptReadResult => receipts({
  sourceState: 'healthy',
  sourcePresent: true,
  filesRead: 4,
  receipts: [{ assignmentUnitId: 'a'.repeat(64) } as PolicyAssignmentReceiptV1],
});

describe('learnedRoutingBacklogItems', () => {
  it('emits the degraded cell on a degraded store read with the recorded counters', async () => {
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({
        sourceState: 'degraded',
        sourcePresent: true,
        complete: false,
        denominatorComplete: false,
        stopReasons: ['invalid-file', 'source-mutated'],
        filesRead: 6,
        bytesRead: 12_000,
        invalidFiles: 2,
      }),
      dispatches: dispatches(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^learned-routing-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('degraded');
    expect(items[0]!.title).toContain('invalid-file');
    expect(items[0]!.area).toBe('learned-routing');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('readPolicyAssignmentReceipts');
    expect(items[0]!.prompt).toContain('inspectRoutingLearningAuthority');
    expect(items[0]!.prompt).toContain('assignment-source-degraded');
    expect(items[0]!.prompt).toContain('mintRoutingAssignmentReceipt');
    expect(items[0]!.prompt).toContain('owner-only');
  });

  it('emits the degraded cell even while the channel is not armed', async () => {
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: false,
      receipts: receipts({
        sourceState: 'degraded',
        sourcePresent: true,
        stopReasons: ['io-error'],
      }),
      dispatches: dispatches(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('degraded');
  });

  it('stays quiet on a missing store for a fresh or disarmed install', async () => {
    // Missing + not armed: the channel is off, nothing should have minted.
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: false,
      receipts: receipts(),
      dispatches: inWindowDispatches(),
    })).toEqual([]);
    // Missing + armed but no recorded dispatches: a quiet install.
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: dispatches(),
    })).toEqual([]);
    // Missing + armed but every dispatch event is outside the window.
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: dispatches({
        events: [dispatchEvent('2026-06-01T00:00:00.000Z')],
      }),
    })).toEqual([]);
    // Missing + armed but the dispatch read itself found nothing.
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: dispatches({ sourceState: 'missing', sourcePresent: false }),
    })).toEqual([]);
  });

  it('emits the missing cell when armed dispatches ran but no receipt store exists', async () => {
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: inWindowDispatches(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^learned-routing-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('receipt store missing');
    expect(items[0]!.area).toBe('learned-routing');
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('mintRoutingAssignmentReceipt');
    expect(items[0]!.prompt).toContain('provenance.key');
    expect(items[0]!.prompt).toContain('assignment-source-missing');
    expect(items[0]!.prompt).toContain('2 dispatch-production event(s)');
    expect(items[0]!.prompt).toContain('owner-only');
  });

  it('records each durable-key verdict in the missing cell prompt', async () => {
    const base = {
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: inWindowDispatches(),
    };
    const absent = await learnedRoutingBacklogItems({ ...base, provenanceKey: () => 'absent' });
    expect(absent).toHaveLength(1);
    expect(absent[0]!.prompt).toContain('NO valid key');
    expect(absent[0]!.prompt).toContain('loadExistingProvenanceKeyReadOnly');
    expect(absent[0]!.prompt).toContain('loadOrCreateKey');

    const present = await learnedRoutingBacklogItems({ ...base, provenanceKey: () => 'present' });
    expect(present).toHaveLength(1);
    expect(present[0]!.prompt).toContain('NOT the blocker');
    expect(present[0]!.prompt).toContain('remaining pre-write gates');

    const unsafe = await learnedRoutingBacklogItems({ ...base, provenanceKey: () => 'unsafe' });
    expect(unsafe).toHaveLength(1);
    expect(unsafe[0]!.prompt).toContain('unsafe permissions');
    expect(unsafe[0]!.prompt).toContain('owner-only');
  });

  it('defaults to the real read-only key probe against the isolated home', async () => {
    // No provenanceKey injection: the worker HOME holds no
    // ~/.ashlr/foundry/provenance.key, so the real probe reports 'absent'.
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: inWindowDispatches(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('NO valid key');
  });

  it('reads a throwing key probe as unusable without dropping the cell', async () => {
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
      dispatches: inWindowDispatches(),
      provenanceKey: () => { throw new Error('probe exploded'); },
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('unsafe permissions');
  });

  it('consults the key probe only when a capture-outage cell emits', async () => {
    const probe = vi.fn((): 'present' | 'absent' | 'unsafe' => 'present');
    // Healthy store: dormant cell path, probe untouched.
    await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true, receipts: healthyWithReceipts(), provenanceKey: probe,
    });
    expect(probe).not.toHaveBeenCalled();
    // Degraded store: degraded cell path, probe untouched.
    await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true,
      receipts: receipts({ sourceState: 'degraded', sourcePresent: true, stopReasons: ['io-error'] }),
      provenanceKey: probe,
    });
    expect(probe).not.toHaveBeenCalled();
    // Missing + armed + in-window dispatches: the probe runs once.
    await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true, receipts: receipts(),
      dispatches: inWindowDispatches(), provenanceKey: probe,
    });
    expect(probe).toHaveBeenCalledTimes(1);
    // Healthy-empty + armed + in-window dispatches: the probe runs once.
    await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
      dispatches: inWindowDispatches(), provenanceKey: probe,
    });
    expect(probe).toHaveBeenCalledTimes(2);
    // Healthy-empty + armed but no dispatches: still untouched.
    await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
      dispatches: dispatches(), provenanceKey: probe,
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('reads the dispatch ledger only when a capture-outage cell needs it', async () => {
    dispatchesReadMock.mockClear();
    // Healthy store: the dispatch read is never consulted.
    await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: healthyWithReceipts(),
    });
    expect(dispatchesReadMock).not.toHaveBeenCalled();
    // Missing + disarmed: still never consulted.
    await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: false,
      receipts: receipts(),
    });
    expect(dispatchesReadMock).not.toHaveBeenCalled();
    // Missing + armed + no injection: the real bounded read runs.
    dispatchesReadMock.mockReturnValueOnce(dispatches());
    await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
    });
    expect(dispatchesReadMock).toHaveBeenCalledWith({
      sinceMs: NOW.getTime() - LEARNED_ROUTING_WINDOW_MS,
      asOfMs: NOW.getTime(),
      inspectionOnly: true,
      canonicalTimestamps: true,
    });
    // Healthy-empty + armed + no injection: the same bounded read runs.
    dispatchesReadMock.mockClear();
    dispatchesReadMock.mockReturnValueOnce(dispatches());
    await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
    });
    expect(dispatchesReadMock).toHaveBeenCalledWith({
      sinceMs: NOW.getTime() - LEARNED_ROUTING_WINDOW_MS,
      asOfMs: NOW.getTime(),
      inspectionOnly: true,
      canonicalTimestamps: true,
    });
  });

  it('reads the receipt store with requireComplete when nothing is injected', async () => {
    receiptsReadMock.mockClear();
    receiptsReadMock.mockReturnValueOnce(receipts());
    await learnedRoutingBacklogItems({ repo: REPO, now: NOW, armed: false });
    expect(receiptsReadMock).toHaveBeenCalledWith({ requireComplete: true });
  });

  it('emits the empty cell when armed dispatches ran but the healthy store holds zero receipts', async () => {
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
      dispatches: inWindowDispatches(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^learned-routing-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('zero receipts');
    expect(items[0]!.area).toBe('learned-routing');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('prepareDirectories');
    expect(items[0]!.prompt).toContain('publishReceiptWithoutClobber');
    expect(items[0]!.prompt).toContain('sample-floor-unmet');
    expect(items[0]!.prompt).toContain('2 dispatch-production event(s)');
    expect(items[0]!.prompt).toContain('owner-only');
    expect(items[0]!.prompt).not.toContain('store root does not exist');
  });

  it('stays quiet on a healthy empty store without armed in-window dispatch evidence', async () => {
    const empty = () => receipts({ sourceState: 'healthy', sourcePresent: true });
    // Healthy-empty + disarmed: the channel is off, nothing should have minted.
    expect(await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: false, receipts: empty(), dispatches: inWindowDispatches(),
    })).toEqual([]);
    // Healthy-empty + armed but no recorded dispatches: a quiet install.
    expect(await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true, receipts: empty(), dispatches: dispatches(),
    })).toEqual([]);
    // Healthy-empty + armed but every dispatch event is outside the window.
    expect(await learnedRoutingBacklogItems({
      repo: REPO, now: NOW, armed: true, receipts: empty(),
      dispatches: dispatches({ events: [dispatchEvent('2026-06-01T00:00:00.000Z')] }),
    })).toEqual([]);
  });

  it('records each durable-key verdict in the empty cell prompt', async () => {
    const base = {
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
      dispatches: inWindowDispatches(),
    };
    const absent = await learnedRoutingBacklogItems({ ...base, provenanceKey: () => 'absent' });
    expect(absent).toHaveLength(1);
    expect(absent[0]!.prompt).toContain('NO valid key');
    expect(absent[0]!.prompt).toContain('CURRENT state');

    const present = await learnedRoutingBacklogItems({ ...base, provenanceKey: () => 'present' });
    expect(present).toHaveLength(1);
    expect(present[0]!.prompt).toContain('NOT the blocker');

    const unsafe = await learnedRoutingBacklogItems({ ...base, provenanceKey: () => 'unsafe' });
    expect(unsafe).toHaveLength(1);
    expect(unsafe[0]!.prompt).toContain('unsafe permissions');
  });

  it('keeps the empty cell id stable across refreshes with shifted counts', async () => {
    const base = {
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
    };
    const first = await learnedRoutingBacklogItems({
      ...base,
      dispatches: dispatches({ events: [dispatchEvent('2026-07-09T12:00:00.000Z')] }),
    });
    const shifted = await learnedRoutingBacklogItems({ ...base, dispatches: inWindowDispatches() });
    expect(first).toHaveLength(1);
    expect(shifted).toHaveLength(1);
    expect(first[0]!.id).toBe(shifted[0]!.id);
    expect(first[0]!.prompt).toContain('1 dispatch-production event(s)');
    expect(shifted[0]!.prompt).toContain('2 dispatch-production event(s)');
    expect(first[0]!.prompt).not.toBe(shifted[0]!.prompt);
  });

  it('emits the dormant cell on a healthy armed store whose receipts are all V1', async () => {
    const items = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({
        sourceState: 'healthy',
        sourcePresent: true,
        filesRead: 3,
        receipts: [
          { assignmentUnitId: 'a'.repeat(64) } as PolicyAssignmentReceiptV1,
          { assignmentUnitId: 'b'.repeat(64) } as PolicyAssignmentReceiptV1,
        ],
      }),
      dispatches: dispatches(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^learned-routing-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('dormant');
    expect(items[0]!.title).toContain('2 receipt(s)');
    expect(items[0]!.area).toBe('learned-routing');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain("causalIdentifiability: 'not-identifiable'");
    expect(items[0]!.prompt).toContain("'identified'");
    expect(items[0]!.prompt).toContain('assignment-causal-identifiability-unavailable');
    expect(items[0]!.prompt).toContain('operationalSteering');
    expect(items[0]!.prompt).toContain('dispatchTrajectoryId');
    expect(items[0]!.prompt).toContain('owner-only');
  });

  it('stays quiet on a healthy empty store and on stored receipts while disarmed', async () => {
    // Healthy + armed but zero recorded receipts: nothing minted yet.
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
      dispatches: dispatches(),
    })).toEqual([]);
    // Healthy + receipts but the channel is off: stale evidence, no work.
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: false,
      receipts: healthyWithReceipts(),
      dispatches: dispatches(),
    })).toEqual([]);
  });

  it('keeps cell ids stable across refreshes with shifted counts', async () => {
    const first = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({
        sourceState: 'degraded',
        sourcePresent: true,
        stopReasons: ['invalid-file'],
        filesRead: 2,
        invalidFiles: 1,
      }),
      dispatches: dispatches(),
    });
    const shifted = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({
        sourceState: 'degraded',
        sourcePresent: true,
        stopReasons: ['invalid-file', 'io-error'],
        filesRead: 9,
        invalidFiles: 4,
        bytesRead: 99_000,
      }),
      dispatches: dispatches(),
    });
    expect(first).toHaveLength(1);
    expect(shifted).toHaveLength(1);
    expect(first[0]!.id).toBe(shifted[0]!.id);
    expect(first[0]!.title).not.toBe(shifted[0]!.title);

    const dormantA = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({
        sourceState: 'healthy',
        sourcePresent: true,
        receipts: [{ assignmentUnitId: 'a'.repeat(64) } as PolicyAssignmentReceiptV1],
      }),
    });
    const dormantB = await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts({
        sourceState: 'healthy',
        sourcePresent: true,
        filesRead: 12,
        receipts: [
          { assignmentUnitId: 'a'.repeat(64) } as PolicyAssignmentReceiptV1,
          { assignmentUnitId: 'b'.repeat(64) } as PolicyAssignmentReceiptV1,
          { assignmentUnitId: 'c'.repeat(64) } as PolicyAssignmentReceiptV1,
        ],
      }),
    });
    expect(dormantA[0]!.id).toBe(dormantB[0]!.id);
    expect(dormantA[0]!.title).not.toBe(dormantB[0]!.title);
  });

  it('emits only for the fleet repository', async () => {
    const degraded = receipts({
      sourceState: 'degraded',
      sourcePresent: true,
      stopReasons: ['io-error'],
    });
    const missingArmed = { receipts: receipts(), armed: true, dispatches: inWindowDispatches() };
    const emptyArmed = {
      receipts: receipts({ sourceState: 'healthy', sourcePresent: true }),
      armed: true,
      dispatches: inWindowDispatches(),
    };
    const dormantArmed = { receipts: healthyWithReceipts(), armed: true };
    for (const scenario of [
      { receipts: degraded, armed: true },
      missingArmed,
      emptyArmed,
      dormantArmed,
    ]) {
      expect(await learnedRoutingBacklogItems({ repo: 'someone/else', now: NOW, ...scenario })).toEqual([]);
      expect(await learnedRoutingBacklogItems({ repo: 'someone/phantom', now: NOW, ...scenario })).toEqual([]);
      expect(await learnedRoutingBacklogItems({ repo: '', now: NOW, ...scenario })).toEqual([]);
      expect(await learnedRoutingBacklogItems({ repo: 'ashlrai/phantom-fork', now: NOW, ...scenario })).toEqual([]);
    }
    for (const alias of [' Phantom ', 'ASHLRAI/PHANTOM']) {
      expect(await learnedRoutingBacklogItems({ repo: alias, now: NOW, ...missingArmed })).toHaveLength(1);
      expect(await learnedRoutingBacklogItems({ repo: alias, now: NOW, ...emptyArmed })).toHaveLength(1);
      expect(await learnedRoutingBacklogItems({ repo: alias, now: NOW, ...dormantArmed })).toHaveLength(1);
    }
  });

  it('returns no items rather than throwing on a read failure', async () => {
    dispatchesReadMock.mockImplementationOnce(() => {
      throw new Error('ledger exploded');
    });
    expect(await learnedRoutingBacklogItems({
      repo: REPO,
      now: NOW,
      armed: true,
      receipts: receipts(),
    })).toEqual([]);
  });
});

describe('discoverBacklog wiring [improve-learned-routing-backlog]', () => {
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
