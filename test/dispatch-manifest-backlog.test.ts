import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkSource } from '../src/core/types.js';
import {
  recordDispatchManifest,
  type DispatchManifestAssignment,
  type DispatchManifestEvent,
} from '../src/core/fleet/dispatch-manifest.js';
import {
  dispatchManifestBacklogItems,
  foldDispatchManifestEvents,
  DISPATCH_MANIFEST_MIN_ITEMS,
} from '../src/core/improve/dispatch-manifest-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-dispatch-manifest-')));
  process.env.HOME = home;
  process.env.ASHLR_HOME = path.join(home, '.ashlr');
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-30T12:00:00Z');
const NOW_MS = NOW.getTime();
const iso = (hoursAgo: number): string => new Date(NOW_MS - hoursAgo * 3_600_000).toISOString();

const REPO_ROOT = fs.realpathSync.native(os.tmpdir());
const PHANTOM_REPO = path.join(REPO_ROOT, 'phantom');
const OTHER_REPO = path.join(REPO_ROOT, 'other-repo');

let seq = 0;
/** Scanner-shaped WorkItem id: `${repo}:${source}:${hash}` — the convention the fold parses. */
const itemId = (repo: string, source: WorkSource | string, tag?: string): string =>
  `${repo}:${source}:${tag ?? `item-${++seq}`}`;

function assignment(id: string, repo: string, source: WorkSource = 'lint'): DispatchManifestAssignment {
  return {
    itemId: id,
    source,
    repo,
    title: `Task for ${id.slice(-16)}`,
    backend: 'claude',
  };
}

interface ManifestSpec {
  assigned?: Array<{ id: string; repo?: string; source?: WorkSource }>;
  unassigned?: string[];
  dryRun?: boolean;
  manifestId?: string;
  /** Inflate counts.unassigned beyond the retained rows to simulate the writer's MAX_ITEMS bound. */
  unassignedTotal?: number;
}

/** A schema-valid DispatchManifestEvent: counts stay consistent (claimed = assigned + unassigned). */
function manifest(ts: string, spec: ManifestSpec = {}): DispatchManifestEvent {
  const assigned = spec.assigned ?? [];
  const unassigned = spec.unassigned ?? [];
  const assignments = assigned.map((a) => assignment(a.id, a.repo ?? PHANTOM_REPO, a.source ?? 'lint'));
  const claimedItemIds = [...assignments.map((a) => a.itemId), ...unassigned];
  const assignedCount = assigned.length;
  const unassignedCount = spec.unassignedTotal ?? unassigned.length;
  const backendCounts: Record<string, number> = {};
  for (const a of assignments) backendCounts[a.backend] = (backendCounts[a.backend] ?? 0) + 1;
  return {
    schemaVersion: 1,
    manifestId: spec.manifestId ?? `manifest-${++seq}`,
    ts,
    mode: 'concurrent',
    dryRun: spec.dryRun ?? false,
    claimedItemIds,
    assignments,
    unassigned: unassigned.map((id) => ({ itemId: id, reason: 'no-slots' as const })),
    slots: { builtin: 2, claude: 3 },
    backendCounts,
    counts: { claimed: assignedCount + unassignedCount, assigned: assignedCount, unassigned: unassignedCount },
  };
}

/** Write events through the real ledger writer so partitions and permissions match production. */
function recordAll(events: DispatchManifestEvent[]): void {
  for (const event of events) {
    const summary = recordDispatchManifest(event);
    expect(summary?.recorded).toBe(true);
  }
}

describe('foldDispatchManifestEvents', () => {
  it('folds a never-assigned starved item across manifests and days', () => {
    const starved = itemId(PHANTOM_REPO, 'lint', 'stuck');
    const events = [
      manifest(iso(50), { unassigned: [starved] }),
      manifest(iso(49), { unassigned: [starved] }),
      manifest(iso(30), { unassigned: [starved] }),
      manifest(iso(5), { unassigned: [starved] }),
      manifest(iso(4), { assigned: [{ id: itemId(PHANTOM_REPO, 'todo', 'fine') }] }),
    ];
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    expect(fold.starved).toHaveLength(1);
    const cell = fold.starved[0]!;
    expect(cell).toMatchObject({
      kind: 'starved-item', repoName: 'phantom', source: 'lint',
      unassignedManifests: 4, assignedManifests: 0,
    });
    expect(cell.days).toHaveLength(3); // 2026-11-28, -29 and -30 UTC days
    expect(cell.itemKey).toMatch(/^[0-9a-f]{16}$/);
    expect(fold.coverage.manifests).toBe(5);
    expect(fold.coverage.unassignedRecords).toBe(4);
    expect(fold.coverage.assignedRecords).toBe(1);
  });

  it('suppresses an item placed at least as often as it is turned away', () => {
    const item = itemId(PHANTOM_REPO, 'self', 'balanced');
    const events = [
      manifest(iso(50), { unassigned: [item] }),
      manifest(iso(49), { unassigned: [item] }),
      manifest(iso(30), { assigned: [{ id: item }] }),
      manifest(iso(29), { assigned: [{ id: item }] }),
      manifest(iso(5), { unassigned: [item] }),
      manifest(iso(4), { unassigned: [item] }),
    ];
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    // 4 unassigned vs 2 assigned manifests → turned away more often than placed → emits.
    expect(fold.starved).toHaveLength(1);
    expect(fold.starved[0]).toMatchObject({ unassignedManifests: 4, assignedManifests: 2 });

    const even = itemId(PHANTOM_REPO, 'self', 'even');
    const events2 = [
      manifest(iso(50), { unassigned: [even] }),
      manifest(iso(49), { unassigned: [even] }),
      manifest(iso(30), { assigned: [{ id: even }] }),
      manifest(iso(29), { assigned: [{ id: even }] }),
      manifest(iso(5), { unassigned: [even] }),
      manifest(iso(4), { unassigned: [even] }),
      manifest(iso(3), { assigned: [{ id: even }] }),
      manifest(iso(2), { assigned: [{ id: even }] }),
    ];
    const fold2 = foldDispatchManifestEvents(events2, { nowMs: NOW_MS, repoName: 'phantom' });
    // 4 unassigned vs 4 assigned → ordinary queue wait, never emits.
    expect(fold2.starved).toHaveLength(0);
  });

  it('enforces the manifest-count and distinct-day recurrence bars', () => {
    const few = itemId(PHANTOM_REPO, 'dep', 'few');
    const oneDay = itemId(PHANTOM_REPO, 'dep', 'oneday');
    const events = [
      manifest(iso(50), { unassigned: [few, oneDay] }),
      manifest(iso(49), { unassigned: [few, oneDay] }),
      manifest(iso(48), { unassigned: [few, oneDay] }), // below MIN_MANIFESTS
      manifest(iso(5), { unassigned: [oneDay] }),       // oneDay reaches 4 manifests but only 2 days? see below
      manifest(iso(4), { unassigned: [oneDay] }),
    ];
    // oneDay: manifests at 50,49,48,5,4 → 5 manifests; days = {~2d ago, today} → 2 days → emits.
    // few: 3 manifests → below bar → silent.
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    expect(fold.starved.map((c) => c.source)).toEqual(['dep']);
    expect(fold.starved).toHaveLength(1);
    expect(fold.starved[0]!.unassignedManifests).toBe(5);
  });

  it('scopes starved cells to the itemId\'s own repo basename and counts the rest', () => {
    const phantom = itemId(PHANTOM_REPO, 'hygiene', 'mine');
    const other = itemId(OTHER_REPO, 'hygiene', 'theirs');
    const unparsed = 'no-colon-id';
    const events = [
      manifest(iso(50), { unassigned: [phantom, other, unparsed] }),
      manifest(iso(49), { unassigned: [phantom, other, unparsed] }),
      manifest(iso(30), { unassigned: [phantom, other, unparsed] }),
      manifest(iso(5), { unassigned: [phantom, other, unparsed] }),
    ];
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    expect(fold.starved).toHaveLength(1);
    expect(fold.starved[0]!.repoName).toBe('phantom');
    // other-repo + unparsable ids are distinct-counted, never guessed into the target.
    expect(fold.coverage.unattributedItems).toBe(2);
    expect(fold.coverage.distinctUnassignedItems).toBe(3);
  });

  it('excludes dryRun manifests, out-of-window rows and conflicting manifest ids', () => {
    const starved = itemId(PHANTOM_REPO, 'goal', 'stuck');
    const conflictA = manifest(iso(40), { manifestId: 'dup-1', unassigned: [starved] });
    const conflictB = { ...conflictA, counts: { ...conflictA.counts, unassigned: conflictA.counts.unassigned + 1 } };
    const events = [
      manifest(iso(50), { unassigned: [starved] }),
      manifest(iso(49), { unassigned: [starved] }),
      manifest(iso(30), { unassigned: [starved] }),
      manifest(iso(5), { unassigned: [starved], dryRun: true }),   // simulation, never evidence
      manifest(iso(4), { unassigned: [starved] }),
      manifest(iso(24 * 9), { unassigned: [starved] }),             // outside the 7-day window
      conflictA,
      conflictB,                                                    // same id, different content → both excluded
      conflictA,                                                    // equal duplicate of conflictA → collapses
    ];
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    // Live in-window evidence: manifests at 50,49,30,4 → 4 unassigned manifests, 2 days.
    expect(fold.starved).toHaveLength(1);
    expect(fold.starved[0]!.unassignedManifests).toBe(4);
    expect(fold.coverage.dryRunManifests).toBe(1);
    expect(fold.coverage.conflictingManifests).toBe(1);
    expect(fold.coverage.duplicateRows).toBe(2); // conflictB + the repeated conflictA row
    expect(fold.coverage.manifests).toBe(4);
  });

  it('marks cells lower-bound when a manifest truncated its item arrays', () => {
    const starved = itemId(PHANTOM_REPO, 'test', 'trunc');
    const events = [
      manifest(iso(50), { unassigned: [starved], unassignedTotal: 9 }),
      manifest(iso(49), { unassigned: [starved] }),
      manifest(iso(30), { unassigned: [starved] }),
      manifest(iso(5), { unassigned: [starved] }),
    ];
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    expect(fold.starved).toHaveLength(1);
    expect(fold.starved[0]!.lowerBound).toBe(true);
    expect(fold.coverage.truncatedManifests).toBe(1);
  });

  it('folds the fleet churn cell only when unplaced work exceeds placements', () => {
    // Rotating distinct items: nobody repeats enough for a starved cell.
    const ids = Array.from({ length: DISPATCH_MANIFEST_MIN_ITEMS + 2 }, (_, i) =>
      itemId(PHANTOM_REPO, 'invent', `rot-${i}`));
    const events = [
      manifest(iso(50), { assigned: [{ id: ids[0]! }], unassigned: ids.slice(1, 4) }),
      manifest(iso(30), { assigned: [{ id: ids[1]! }], unassigned: ids.slice(2, 6) }),
      manifest(iso(5), { assigned: [{ id: ids[2]! }], unassigned: ids.slice(3) }),
      manifest(iso(4), { assigned: [{ id: ids[3]! }], unassigned: ids.slice(0, 3) }),
    ];
    // unassigned rows: 3+4+5+3 = 15 > assigned 4; distinct unassigned items = 8; 2 days.
    const fold = foldDispatchManifestEvents(events, { nowMs: NOW_MS, repoName: 'phantom' });
    expect(fold.starved).toHaveLength(0);
    expect(fold.fleet).not.toBeNull();
    expect(fold.fleet).toMatchObject({
      kind: 'unplaced-plans',
      manifests: 4,
      manifestsObserved: 4,
      unassignedRecords: 15,
      assignedRecords: 4,
      distinctItems: ids.length,
    });
    expect(fold.fleet!.days).toHaveLength(3); // manifests stamp three distinct UTC days

    // Same shape but placements dominate → no fleet cell.
    const healthy = [
      manifest(iso(50), { assigned: ids.slice(0, 6).map((id) => ({ id })), unassigned: ids.slice(6) }),
      manifest(iso(30), { assigned: ids.slice(0, 6).map((id) => ({ id })), unassigned: ids.slice(6) }),
      manifest(iso(5), { assigned: ids.slice(0, 6).map((id) => ({ id })), unassigned: ids.slice(6) }),
      manifest(iso(4), { assigned: ids.slice(0, 6).map((id) => ({ id })), unassigned: ids.slice(6) }),
    ];
    const fold2 = foldDispatchManifestEvents(healthy, { nowMs: NOW_MS, repoName: 'phantom' });
    expect(fold2.fleet).toBeNull();
  });
});

describe('dispatchManifestBacklogItems', () => {
  it('emits a valid priority-3 item for a recurring starved work item', async () => {
    const starved = itemId(PHANTOM_REPO, 'security', 'stuck');
    recordAll([
      manifest(iso(50), { unassigned: [starved] }),
      manifest(iso(49), { unassigned: [starved] }),
      manifest(iso(30), { unassigned: [starved] }),
      manifest(iso(5), { unassigned: [starved] }),
    ]);
    const items = await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(items.length).toBeGreaterThanOrEqual(1);
    const item = items.find((i) => i.title.includes('dispatch slots'))!;
    expect(item).toBeDefined();
    expect(item.id).toMatch(/^dispatch-manifest-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-manifest' });
    expect(item.prompt).toContain("'no-slots'");
    expect(item.prompt).toContain('candidate-filter');
    expect(item.prompt).toContain('parent-tier');
    expect(item.prompt).toContain('dispatch-manifests');
    expect(item.prompt).toContain('planConcurrentDispatch');
    expect(item.prompt).toContain('no-change');
    // The raw itemId (which embeds the repo path) never reaches the prompt.
    expect(item.prompt).not.toContain(starved);
    expect(item.prompt).not.toContain(PHANTOM_REPO);
  });

  it('emits the fleet churn item only for the phantom target', async () => {
    const ids = Array.from({ length: DISPATCH_MANIFEST_MIN_ITEMS + 1 }, (_, i) =>
      itemId(PHANTOM_REPO, 'invent', `churn-${i}`));
    recordAll([
      manifest(iso(50), { assigned: [{ id: ids[0]! }], unassigned: ids.slice(1, 4) }),
      manifest(iso(30), { assigned: [{ id: ids[1]! }], unassigned: ids.slice(2, 6) }),
      manifest(iso(5), { assigned: [{ id: ids[2]! }], unassigned: ids.slice(3) }),
      manifest(iso(4), { assigned: [{ id: ids[3]! }], unassigned: ids.slice(0, 3) }),
    ]);
    const phantomItems = await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    const fleet = phantomItems.find((i) => i.title.includes('turning away more claimed work'));
    expect(fleet).toBeDefined();
    expect(validBacklogItem(fleet!)).not.toBeNull();
    expect(fleet!.prompt).toContain('churn view');

    const otherItems = await dispatchManifestBacklogItems({ repo: 'ashlrai/other', now: NOW });
    expect(otherItems.find((i) => i.title.includes('turning away more claimed work'))).toBeUndefined();
  });

  it('emits nothing for a missing ledger, clean manifests, or below-bar evidence', async () => {
    // Missing source: fresh install state.
    expect(await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);

    // Clean manifests: assignments only, no unplaced work.
    recordAll([
      manifest(iso(50), { assigned: [{ id: itemId(PHANTOM_REPO, 'todo', 'a') }] }),
      manifest(iso(30), { assigned: [{ id: itemId(PHANTOM_REPO, 'todo', 'b') }] }),
    ]);
    expect(await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
  });

  it('derives stable ids across refreshes and honours the limit', async () => {
    const a = itemId(PHANTOM_REPO, 'doc', 'aaa');
    const b = itemId(PHANTOM_REPO, 'doc', 'bbb');
    recordAll([
      manifest(iso(50), { unassigned: [a, b] }),
      manifest(iso(49), { unassigned: [a, b] }),
      manifest(iso(30), { unassigned: [a, b] }),
      manifest(iso(5), { unassigned: [a, b] }),
    ]);
    const first = await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    const second = await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    const starvedFirst = first.filter((i) => i.title.includes('dispatch slots'));
    const starvedSecond = second.filter((i) => i.title.includes('dispatch slots'));
    expect(starvedFirst).toHaveLength(2);
    expect(starvedSecond.map((i) => i.id)).toEqual(starvedFirst.map((i) => i.id));
    const one = await dispatchManifestBacklogItems({ repo: 'ashlrai/phantom', now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(first[0]!.id);
  });
});
