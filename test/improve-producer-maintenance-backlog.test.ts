import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldProducerMaintenance,
  producerMaintenanceBacklogItems,
  PRODUCER_MAINTENANCE_CELLS,
  PRODUCER_MAINTENANCE_RECURRING,
} from '../src/core/improve/producer-maintenance-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-producer-maintenance-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-24T12:00:00Z');
const iso = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();

interface PassOverrides {
  eligible?: number;
  queued?: number;
  failed?: number;
  inboxAvailable?: boolean;
  dispatchState?: string;
  dispatchComplete?: boolean;
  dispatchInvalidRows?: number;
  dispatchUnreadableFiles?: number;
  dispatchStopReasons?: string[];
  handoffState?: string;
  handoffInvalidRows?: number;
  handoffConflictingIds?: number;
  handoffCompactionUnavailable?: number;
  pruneFailed?: number;
  lifecycleUnavailable?: number;
  reservationState?: string;
  reservationsBlocked?: number;
  resliceMissing?: number;
  rejectionScanned?: number;
  rejectionWritten?: number;
  rejectionSkipped?: number;
  rejectionSourceComplete?: boolean;
  extra?: Record<string, unknown>;
}

/** A persisted DaemonTick-shaped row whose producerMaintenance records one clean proposal-repair pass. */
const pass = (hoursAgo: number, o: PassOverrides = {}): Record<string, unknown> => ({
  ts: iso(hoursAgo),
  reason: 'ok',
  producerMaintenance: {
    selfHeal: true,
    invent: false,
    ancillary: true,
    proposalRepair: true,
    proposalRepairEligible: o.eligible ?? 5,
    proposalRepairQueued: o.queued ?? 3,
    proposalRepairFailed: o.failed ?? 0,
    proposalRepairInboxAvailable: o.inboxAvailable ?? true,
    dispatchCaptureRepairScanned: 4,
    dispatchCaptureRepairEligible: 1,
    dispatchCaptureRepairQueued: 1,
    dispatchCaptureRepairFailed: 0,
    dispatchNoDiffResliceScanned: 4,
    dispatchNoDiffResliceEligible: 1,
    dispatchNoDiffResliceQueued: 1,
    dispatchNoDiffResliceFailed: 0,
    dispatchRepairRetired: 1,
    dispatchRepairExhausted: 0,
    dispatchRepairQuarantined: 0,
    dispatchRepairPruned: 2,
    dispatchRepairPruneFailed: o.pruneFailed ?? 0,
    dispatchRepairLifecycleUnavailable: o.lifecycleUnavailable ?? 0,
    repairRootAdmissionConsidered: 6,
    repairRootAdmissionAdmitted: 3,
    repairRootAdmissionAlreadyActive: 1,
    repairRootAdmissionRootless: 0,
    repairRootAdmissionDepthRejected: 0,
    repairHandoffObservations: 4,
    repairHandoffInvalidRows: o.handoffInvalidRows ?? 0,
    repairHandoffConflictingIds: o.handoffConflictingIds ?? 0,
    repairHandoffSourceState: o.handoffState ?? 'healthy',
    repairHandoffCompacted: 1,
    repairHandoffCompactionUnavailable: o.handoffCompactionUnavailable ?? 0,
    dispatchRepairSourceState: o.dispatchState ?? 'healthy',
    dispatchRepairSourceComplete: o.dispatchComplete ?? true,
    dispatchRepairSourceInvalidRows: o.dispatchInvalidRows ?? 0,
    dispatchRepairSourceUnreadableFiles: o.dispatchUnreadableFiles ?? 0,
    dispatchRepairSourceStopReasons: o.dispatchStopReasons ?? [],
    diagnosticResliceParentsResolved: 2,
    diagnosticResliceParentsMissing: o.resliceMissing ?? 0,
    ...(o.reservationState !== undefined || o.reservationsBlocked !== undefined
      ? {
        repairAttemptReservationState: o.reservationState ?? 'blocked-ambiguous',
        repairAttemptReservationsBlocked: o.reservationsBlocked ?? 1,
      }
      : {}),
    ...(o.rejectionScanned !== undefined
      ? {
        rejectionLearningScanned: o.rejectionScanned,
        rejectionLearningWritten: o.rejectionWritten ?? 0,
        rejectionLearningSkipped: o.rejectionSkipped ?? 0,
        rejectionLearningSourceComplete: o.rejectionSourceComplete ?? true,
      }
      : {}),
    ...(o.extra ?? {}),
  },
});

/** A tick where producer maintenance was cadence-skipped — a designed hold. */
const cadenceTick = (hoursAgo: number): Record<string, unknown> => ({
  ts: iso(hoursAgo),
  reason: 'ok',
  producerMaintenance: {
    selfHeal: false, invent: false, ancillary: false, proposalRepair: false,
    skippedByCadence: true, nextAfter: iso(-1),
    diagnosticResliceParentsResolved: 0, diagnosticResliceParentsMissing: 0,
  },
});

/** A tick where the foundry config gate disabled the repair lane — a designed hold. */
const disabledTick = (hoursAgo: number): Record<string, unknown> => ({
  ts: iso(hoursAgo),
  reason: 'ok',
  producerMaintenance: { selfHeal: true, invent: false, ancillary: true, proposalRepair: false },
});

/** A tick with no producerMaintenance record at all. */
const idleTick = (hoursAgo: number): Record<string, unknown> => ({ ts: iso(hoursAgo), reason: 'ok' });

/** Write daemon.json under a scratch ASHLR root and return the rootDir option. */
const writeState = (rootName: string, state: unknown): string => {
  const root = path.join(home, rootName);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'daemon.json'), typeof state === 'string' ? state : `${JSON.stringify(state)}\n`);
  return root;
};

/** Inbox-abort passes — the record the proposals-inbox catch (and the daemon's own catch) writes. */
const inboxAbort = (hoursAgo: number): Record<string, unknown> => pass(hoursAgo, {
  eligible: 0, queued: 0, failed: 1, inboxAvailable: false,
  dispatchState: 'degraded', dispatchComplete: false, dispatchUnreadableFiles: 1,
  dispatchStopReasons: ['io-error'],
});

/** Dispatch-source-abort passes — the record the degraded read's early return writes. */
const dispatchAbort = (hoursAgo: number): Record<string, unknown> => pass(hoursAgo, {
  eligible: 0, queued: 0, failed: 1, inboxAvailable: true,
  dispatchState: 'degraded', dispatchComplete: false, dispatchInvalidRows: 3,
  dispatchUnreadableFiles: 1, dispatchStopReasons: ['byte-limit', 'io-error'],
});

describe('producer maintenance fold', () => {
  it('counts each adverse cell per tick and keeps the recorded denominators', () => {
    const rows = [
      inboxAbort(9), dispatchAbort(8), dispatchAbort(7),
      pass(6, { failed: 2 }), pass(5, { failed: 1 }), pass(4, { failed: 3 }),
      pass(3, { lifecycleUnavailable: 2 }), pass(2, { pruneFailed: 1 }), pass(1, { pruneFailed: 1 }),
      cadenceTick(0), idleTick(0),
    ];
    const fold = foldProducerMaintenance(rows, NOW);
    expect(fold.ticks).toBe(11);
    expect(fold.maintenanceTicks).toBe(10);
    expect(fold.repairPasses).toBe(9);
    expect(fold.repairSkippedTicks).toBe(1);
    expect(fold.cadenceSkippedTicks).toBe(1);
    const cells = new Map(fold.cells.map((c) => [c.cell, c]));
    expect(cells.get('inbox-unavailable')?.ticks).toBe(1);
    expect(cells.get('dispatch-source')?.ticks).toBe(2);
    expect(cells.get('repair-queue-failures')?.ticks).toBe(3);
    expect(cells.get('repair-lifecycle-unavailable')?.ticks).toBe(1);
    expect(cells.get('repair-prune-failed')?.ticks).toBe(2);
    // The abort paths never double-count as unexplained queue failures.
    expect(cells.get('repair-queue-failures')?.firstSeen).toBe(iso(6));
    // Dispatch-source stop reasons aggregate per cell.
    const dispatch = cells.get('dispatch-source')!;
    expect(dispatch.stopReasons.get('byte-limit')).toBe(2);
    expect(dispatch.stopReasons.get('io-error')).toBe(2);
    // Funnel context sums recorded tallies only.
    expect(fold.eligible).toBe(30);
    expect(fold.failed).toBe(9);
  });

  it('partitions the abort paths so one root cause emits one cell', () => {
    const rows = [inboxAbort(5), dispatchAbort(4), pass(3, { failed: 1 })];
    const fold = foldProducerMaintenance(rows, NOW);
    const cells = fold.cells.map((c) => c.cell);
    expect(cells).toContain('inbox-unavailable');
    expect(cells).toContain('dispatch-source');
    expect(cells).toContain('repair-queue-failures');
    expect(cells.filter((c) => c === 'inbox-unavailable')).toHaveLength(1);
    // The inbox abort fabricates degraded dispatch fields — the guard keeps
    // them from also firing dispatch-source or repair-queue-failures.
    const inbox = fold.cells.find((c) => c.cell === 'inbox-unavailable')!;
    expect(inbox.ticks).toBe(1);
  });

  it('fires the journal, compaction, reservation, reslice and learning cells on their recorded fields', () => {
    const rows = [
      pass(9, { handoffState: 'degraded' }),
      pass(8, { handoffInvalidRows: 2, handoffConflictingIds: 1 }),
      pass(7, { handoffCompactionUnavailable: 1 }),
      pass(6, { reservationState: 'blocked-ambiguous', reservationsBlocked: 3 }),
      pass(5, { resliceMissing: 4 }),
      pass(4, { rejectionScanned: 12, rejectionWritten: 3, rejectionSkipped: 2, rejectionSourceComplete: false }),
      pass(3, { rejectionScanned: 9, rejectionWritten: 1, rejectionSourceComplete: false }),
    ];
    const fold = foldProducerMaintenance(rows, NOW);
    const cells = new Map(fold.cells.map((c) => [c.cell, c]));
    expect(cells.get('handoff-journal')?.ticks).toBe(2);
    expect(cells.get('handoff-compaction')?.ticks).toBe(1);
    expect(cells.get('repair-reservations-blocked')?.ticks).toBe(1);
    expect(cells.get('reslice-parents-missing')?.ticks).toBe(1);
    expect(cells.get('rejection-learning-incomplete')?.ticks).toBe(2);
    expect(fold.rejectionSweeps).toBe(2);
    expect(fold.reservationBlocked).toBe(3);
    expect(fold.resliceMissing).toBe(4);
    expect(fold.rejectionScanned).toBe(21);
  });

  it('never fires on designed holds, healthy passes or the credit sweep\'s own fields', () => {
    const rows = [
      // Cadence skip and config-disabled lane.
      cadenceTick(11), disabledTick(10),
      // Fresh-install 'missing' sources are not adverse.
      pass(9, { dispatchState: 'missing', handoffState: 'missing' }),
      // Lifecycle dispositions and admission guards are designed outcomes.
      pass(8, { extra: {
        dispatchRepairRetired: 4, dispatchRepairExhausted: 2, dispatchRepairQuarantined: 1,
        dispatchRepairPruned: 6,
        repairRootAdmissionRootless: 2, repairRootAdmissionDepthRejected: 1,
        repairRootAdmissionAlreadyActive: 3,
      } }),
      // The credit sweep's adverse record belongs to credit-release-backlog.
      pass(7, { extra: {
        postMergeCreditScanned: 40, postMergeCreditReleased: 0, postMergeCreditSkipped: 40,
        postMergeCreditSourceComplete: false,
        postMergeCreditSkippedByReason: { 'stability-ledger-degraded': 40 },
      } }),
      // Healthy learning sweep.
      pass(6, { rejectionScanned: 8, rejectionWritten: 2, rejectionSourceComplete: true }),
      idleTick(5),
    ];
    const fold = foldProducerMaintenance(rows, NOW);
    expect(fold.ticks).toBe(7);
    expect(fold.maintenanceTicks).toBe(6);
    expect(fold.repairPasses).toBe(4);
    expect(fold.repairSkippedTicks).toBe(2);
    expect(fold.cadenceSkippedTicks).toBe(1);
    expect(fold.rejectionSweeps).toBe(1);
    expect(fold.cells).toEqual([]);
  });

  it('treats ticks without parseable timestamps or producerMaintenance as context, not evidence', () => {
    const rows = [
      pass(9, { failed: 1 }), pass(8, { failed: 1 }), pass(7, { failed: 1 }),
      { ts: 'not-a-date', producerMaintenance: { proposalRepairFailed: 9 } },
      { producerMaintenance: { proposalRepairFailed: 9 } },
      'garbage',
      null,
      42,
    ];
    const fold = foldProducerMaintenance(rows, NOW);
    expect(fold.ticks).toBe(3);
    expect(fold.skippedTicks).toBe(5);
    expect(fold.cells.map((c) => c.cell)).toEqual(['repair-queue-failures']);
    expect(fold.cells[0]!.ticks).toBe(3);
  });

  it('drops ticks outside the window', () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => pass(24 * 9 - i, { failed: 1 })),
      pass(10, { failed: 1 }),
    ];
    const fold = foldProducerMaintenance(rows, NOW);
    expect(fold.ticks).toBe(1);
    expect(fold.cells[0]).toMatchObject({ cell: 'repair-queue-failures', ticks: 1 });
  });

  it('keeps every cell kind inside the declared vocabulary', () => {
    for (const cell of PRODUCER_MAINTENANCE_CELLS) expect(typeof cell).toBe('string');
    expect(PRODUCER_MAINTENANCE_CELLS).toHaveLength(10);
  });
});

describe('producerMaintenanceBacklogItems', () => {
  it('turns a recurring adverse cell into a valid priority-3 backlog item', async () => {
    const rootDir = writeState('.ashlr-a', {
      running: false,
      ticks: Array.from({ length: PRODUCER_MAINTENANCE_RECURRING + 1 }, (_, i) => inboxAbort(50 - i)),
    });
    const items = await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^producer-maintenance-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'producer-maintenance' });
    expect(item.title).toContain('proposals inbox');
    expect(item.prompt).toContain('proposalRepairInboxAvailable:false');
    expect(item.prompt).toContain('4 of 4 in-window producer-repair pass(es)');
    expect(item.prompt).toContain('daemon.json');
    expect(item.prompt).toContain('phm daemon status');
    expect(item.prompt).toContain('listProposalsDetailed');
    expect(item.prompt).toContain('proposal repair queue failed');
    expect(item.prompt).toContain('postMergeCredit');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('repair-handoff');
  });

  it('emits items for every machinery cell with cell-specific framing', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => dispatchAbort(90 - i)),
      ...Array.from({ length: 3 }, (_, i) => pass(80 - i, { handoffState: 'degraded' })),
      ...Array.from({ length: 3 }, (_, i) => pass(70 - i, { handoffCompactionUnavailable: 1 })),
      ...Array.from({ length: 3 }, (_, i) => pass(60 - i, { failed: 1 })),
      ...Array.from({ length: 3 }, (_, i) => pass(50 - i, { lifecycleUnavailable: 1 })),
      ...Array.from({ length: 3 }, (_, i) => pass(40 - i, { pruneFailed: 1 })),
      ...Array.from({ length: 3 }, (_, i) => pass(30 - i, { reservationState: 'blocked-ambiguous', reservationsBlocked: 2 })),
      ...Array.from({ length: 3 }, (_, i) => pass(20 - i, { resliceMissing: 2 })),
      ...Array.from({ length: 3 }, (_, i) => pass(10 - i, { rejectionScanned: 7, rejectionSourceComplete: false })),
    ];
    const rootDir = writeState('.ashlr-b', { ticks: rows });
    const items = await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW, limit: 10 });
    // inbox-unavailable never fired here; the other nine cells each did.
    expect(items).toHaveLength(9);
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes('Dispatch-event source'))).toBe(true);
    expect(titles.some((t) => t.includes('healthy bar'))).toBe(true);
    expect(titles.some((t) => t.includes('compaction'))).toBe(true);
    expect(titles.some((t) => t.includes('mutation locks'))).toBe(true);
    expect(titles.some((t) => t.includes('lifecycle'))).toBe(true);
    expect(titles.some((t) => t.includes('pruning'))).toBe(true);
    expect(titles.some((t) => t.includes('reservations'))).toBe(true);
    expect(titles.some((t) => t.includes('reslices'))).toBe(true);
    expect(titles.some((t) => t.includes('Rejection-learning'))).toBe(true);
    const dispatch = items.find((i) => i.title.includes('Dispatch-event source'))!;
    expect(dispatch.prompt).toContain('byte-limit×3');
    expect(dispatch.prompt).toContain('dispatchRepairSourceStopReasons');
    const rejection = items.find((i) => i.title.includes('Rejection-learning'))!;
    expect(rejection.prompt).toContain('3 of 3 in-window rejection-learning sweep(s)');
    const reservation = items.find((i) => i.title.includes('reservations'))!;
    expect(reservation.prompt).toContain('3 of 27 in-window producer-maintenance tick(s)');
  });

  it('emits nothing below the recurring bar or when only healthy passes record', async () => {
    const below = writeState('.ashlr-c', {
      ticks: [
        ...Array.from({ length: PRODUCER_MAINTENANCE_RECURRING - 1 }, (_, i) => pass(50 - i, { failed: 1 })),
        pass(10, { failed: 0 }),
      ],
    });
    expect(await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir: below, now: NOW })).toEqual([]);
    const clean = writeState('.ashlr-d', {
      ticks: [
        ...Array.from({ length: 8 }, (_, i) => pass(50 - i)),
        cadenceTick(2), disabledTick(1), idleTick(0),
      ],
    });
    expect(await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir: clean, now: NOW })).toEqual([]);
  });

  it('emits nothing for stale history, a missing file, malformed JSON or a non-array ticks', async () => {
    const stale = writeState('.ashlr-e', {
      ticks: Array.from({ length: 5 }, (_, i) => inboxAbort(24 * 9 - i)),
    });
    expect(await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir: stale, now: NOW })).toEqual([]);
    expect(await producerMaintenanceBacklogItems({
      repo: 'ashlrai/phantom', rootDir: path.join(home, 'no-such-root'), now: NOW,
    })).toEqual([]);
    const malformed = writeState('.ashlr-f', '{not json');
    expect(await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir: malformed, now: NOW })).toEqual([]);
    const noTicks = writeState('.ashlr-g', { running: true, ticks: 'corrupt' });
    expect(await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir: noTicks, now: NOW })).toEqual([]);
  });

  it('emits nothing for another repository — the repair machinery is this install\'s', async () => {
    const rootDir = writeState('.ashlr-h', {
      ticks: Array.from({ length: PRODUCER_MAINTENANCE_RECURRING + 1 }, (_, i) => inboxAbort(50 - i)),
    });
    expect(await producerMaintenanceBacklogItems({ repo: 'ashlrai/other', rootDir, now: NOW })).toEqual([]);
    expect(await producerMaintenanceBacklogItems({ repo: 'phantom', rootDir, now: NOW })).not.toEqual([]);
  });

  it('scrubs secret-shaped stop reasons before they reach a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const rows = Array.from({ length: 3 }, (_, i) => dispatchAbort(50 - i));
    for (const row of rows) {
      (row['producerMaintenance'] as Record<string, unknown>)['dispatchRepairSourceStopReasons'] = [token, 'io-error'];
    }
    const rootDir = writeState('.ashlr-i', { ticks: rows });
    const items = await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...Array.from({ length: 5 }, (_, i) => pass(60 - i, { failed: 1 })),
      ...Array.from({ length: 4 }, (_, i) => pass(55 - i, { pruneFailed: 1 })),
      ...Array.from({ length: 3 }, (_, i) => pass(50 - i, { lifecycleUnavailable: 1 })),
    ];
    const rootDir = writeState('.ashlr-j', { ticks: rows });
    const first = await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    const second = await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(first).toHaveLength(3);
    expect(first[0]!.title).toContain('mutation locks');
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const one = await producerMaintenanceBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(first[0]!.id);
  });

  it('appends producer-maintenance items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the fold at the real clock, so fixture ticks
    // stamp relative to it — the 7-day window is the fold's own.
    const recent = (hoursAgo: number): string => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const rows = Array.from({ length: PRODUCER_MAINTENANCE_RECURRING + 1 }, (_, i) => ({
      ts: recent(50 - i),
      reason: 'ok',
      producerMaintenance: {
        selfHeal: true, ancillary: true, proposalRepair: true,
        proposalRepairEligible: 0, proposalRepairQueued: 0, proposalRepairFailed: 1,
        proposalRepairInboxAvailable: false,
        dispatchRepairSourceState: 'degraded', dispatchRepairSourceComplete: false,
        dispatchRepairSourceInvalidRows: 0, dispatchRepairSourceUnreadableFiles: 1,
        dispatchRepairSourceStopReasons: ['io-error'],
        repairHandoffSourceState: 'healthy',
      },
    }));
    const root = path.join(home, '.ashlr');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'daemon.json'), `${JSON.stringify({ running: true, ticks: rows })}\n`);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const items = first.items.filter((i) => i.id.startsWith('producer-maintenance-'));
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(items)).toBe(items.length);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('producer-maintenance-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('producer-maintenance-'))).toHaveLength(items.length);
  });
});
