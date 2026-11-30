import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUTOMERGE_CANARY_MIN_OBSERVATIONS,
  automergeCanaryBacklogItems,
  foldAutomergeCanaryEvidence,
} from '../src/core/improve/automerge-canary-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import {
  activateShadow,
  appendShadowObservation,
  type AutoMergeCanaryActivationInput,
  type AutoMergeCanaryCas,
  type AutoMergeCanaryReadResult,
  type AutoMergeCanaryShadowObservationInput,
  type AutoMergeCanaryStateV1,
} from '../src/core/fleet/automerge-canary-store.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const DAY_MS = 24 * 60 * 60 * 1000;
const REPO = 'ashlrai/phantom';

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = mkdtempSync(join(tmpdir(), 'improve-automerge-canary-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

function rev(
  epochId: string,
  revision: number,
  attempts: number,
  ev: Record<string, unknown> | null,
): AutoMergeCanaryStateV1 {
  return {
    epochId,
    revision,
    shadowCounters: {
      attempts, eligible: 0, rejected: 0, bindingMismatches: 0, inspectionErrors: 0, casRetries: 0,
    },
    lastShadowEvidence: ev === null ? null : {
      observationDigest: `d${epochId}-${revision}`,
      observedAt: new Date(NOW_MS - DAY_MS).toISOString(),
      outcome: 'eligible',
      mismatchFields: [],
      ...ev,
    },
  } as unknown as AutoMergeCanaryStateV1;
}

function readResult(
  revisions: AutoMergeCanaryStateV1[],
  extra: Partial<AutoMergeCanaryReadResult> = {},
): AutoMergeCanaryReadResult {
  const active = revisions.length > 0;
  return {
    enforceSupported: false,
    sourceState: 'healthy',
    severity: 'none',
    status: active ? 'shadow' : 'inactive',
    active,
    state: active ? revisions[revisions.length - 1]! : null,
    revisions,
    terminalEpochs: [],
    diagnostics: [],
    limitExceeded: false,
    ...extra,
  };
}

const storeWith = (read: AutoMergeCanaryReadResult) =>
  () => read;

/** `n` consecutive observations of one outcome inside epoch e1, ending at revision n. */
function outcomeChain(epochId: string, outcome: string, n: number, over: Record<string, unknown> = {}): AutoMergeCanaryStateV1[] {
  const rows: AutoMergeCanaryStateV1[] = [rev(epochId, 1, 0, null)];
  for (let i = 1; i <= n; i += 1) {
    rows.push(rev(epochId, i + 1, i, {
      outcome,
      observedAt: new Date(NOW_MS - DAY_MS + i * 60_000).toISOString(),
      observationDigest: digest(`${epochId}-${outcome}-${i}`),
      ...over,
    }));
  }
  return rows;
}

describe('automergeCanaryBacklogItems', () => {
  it('returns nothing for a missing store — the never-activated state is a clean empty', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith({
        enforceSupported: false, sourceState: 'missing', severity: 'none', status: 'inactive',
        active: false, state: null, revisions: [], terminalEpochs: [], diagnostics: [], limitExceeded: false,
      }),
    });
    expect(items).toEqual([]);
  });

  it('returns nothing when every observation came back eligible', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult(outcomeChain('e1', 'eligible', 5))),
    });
    expect(items).toEqual([]);
  });

  it('emits one item for recurring rejected observations at the recurrence bar', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult(outcomeChain('e1', 'rejected', AUTOMERGE_CANARY_MIN_OBSERVATIONS))),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^automerge-canary-[0-9a-f]{16}$/);
    expect(item.area).toBe('automerge-canary');
    expect(item.repo).toBe(REPO);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('rejected by the canary classifier');
    expect(item.prompt).toContain(`${AUTOMERGE_CANARY_MIN_OBSERVATIONS} observation(s)`);
    expect(item.prompt).toContain('automerge-canary-observer.ts');
  });

  it('stays quiet below the recurrence bar and outside the window', async () => {
    const below = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult(outcomeChain('e1', 'rejected', AUTOMERGE_CANARY_MIN_OBSERVATIONS - 1))),
    });
    expect(below).toEqual([]);
    const stale = outcomeChain('e1', 'inspection-error', 5).map((row, i) => {
      if (i === 0 || row.lastShadowEvidence === null) return row;
      return {
        ...row,
        lastShadowEvidence: {
          ...row.lastShadowEvidence,
          observedAt: new Date(NOW_MS - 30 * DAY_MS).toISOString(),
        },
      } as AutoMergeCanaryStateV1;
    });
    const outside = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult(stale)),
    });
    expect(outside).toEqual([]);
  });

  it('names the mismatched binding fields on a binding-mismatch cell', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult(outcomeChain('e1', 'binding-mismatch', 4, { mismatchFields: ['policyDigest', 'headOid'] }))),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('policyDigest×4');
    expect(items[0]!.prompt).toContain('headOid×4');
    expect(items[0]!.prompt).toContain('bindingMismatches in src/core/fleet/automerge-canary-observer.ts');
  });

  it('emits separate cells per adverse outcome and caps the item count', async () => {
    const e1 = outcomeChain('e1', 'rejected', 3);
    const e2 = outcomeChain('e2', 'inspection-error', 3);
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult([...e1, ...e2])),
      limit: 1,
    });
    expect(items).toHaveLength(1);
    const all = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult([...e1, ...e2])),
    });
    expect(all).toHaveLength(2);
    expect(new Set(all.map((i) => i.id)).size).toBe(2);
    expect(all.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits a health item on a degraded read even with no observations', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith({
        enforceSupported: false, sourceState: 'degraded', severity: 'critical', status: 'critical',
        active: false, state: null, revisions: [], terminalEpochs: [],
        diagnostics: ['chain-broken', 'revision-gap'], limitExceeded: false,
      }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('chain-broken');
    expect(items[0]!.prompt).toContain('degraded');
  });

  it('emits a health item for halt-requested and critical operational states, never for clean shadow or halted', async () => {
    const haltRequested = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult([rev('e1', 1, 0, null)], {
        status: 'halt-requested',
        state: { ...(rev('e1', 1, 0, null)), state: 'halt-requested', pendingEffect: { kind: 'halt-shadow', effectDigest: 'x'.repeat(64), requestedAt: new Date(NOW_MS).toISOString() } } as AutoMergeCanaryStateV1,
      })),
    });
    expect(haltRequested).toHaveLength(1);
    expect(haltRequested[0]!.prompt).toContain('halt-requested');

    const clean = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult(outcomeChain('e1', 'eligible', 2))),
    });
    expect(clean).toEqual([]);

    const halted = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: storeWith(readResult([], {
        status: 'halted', active: false, state: null,
        terminalEpochs: [{ epochId: 'e0' } as never],
      })),
    });
    expect(halted).toEqual([]);
  });

  it('emits nothing for another repository — the canary describes this install only', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: 'someone/else',
      now: NOW,
      readStore: storeWith(readResult(outcomeChain('e1', 'rejected', 4))),
    });
    expect(items).toEqual([]);
  });

  it('re-derives the same ids while the pattern persists', async () => {
    const read = readResult(outcomeChain('e1', 'inspection-error', 3));
    const first = await automergeCanaryBacklogItems({ repo: REPO, now: NOW, readStore: storeWith(read) });
    const second = await automergeCanaryBacklogItems({ repo: REPO, now: new Date(NOW_MS + DAY_MS), readStore: storeWith(read) });
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
  });

  it('never throws — a throwing reader yields no items', async () => {
    const items = await automergeCanaryBacklogItems({
      repo: REPO,
      now: NOW,
      readStore: () => { throw new Error('store exploded'); },
    });
    expect(items).toEqual([]);
  });
});

describe('foldAutomergeCanaryEvidence', () => {
  it('recovers observations only through the attempts+1 transition inside one epoch', () => {
    const rows = [
      rev('e1', 1, 0, null),
      rev('e1', 2, 1, { outcome: 'rejected', observationDigest: 'a'.repeat(64), observedAt: new Date(NOW_MS - 1000).toISOString() }),
      // Same attempts — a non-observation revision (halt/lease/blocker update) carrying stale evidence must not recount.
      rev('e1', 3, 1, { outcome: 'inspection-error', observationDigest: 'b'.repeat(64), observedAt: new Date(NOW_MS - 500).toISOString() }),
      // A different epoch's rows never pair with e1's.
      rev('e2', 1, 0, null),
      rev('e2', 2, 1, { outcome: 'binding-mismatch', observationDigest: 'c'.repeat(64), observedAt: new Date(NOW_MS - 250).toISOString() }),
    ];
    const { cells, observations, outsideWindow } = foldAutomergeCanaryEvidence(readResult(rows), { nowMs: NOW_MS });
    expect(observations).toBe(2);
    expect(outsideWindow).toBe(0);
    // One rejected + one binding-mismatch — both below the bar.
    expect(cells).toEqual([]);
  });

  it('collapses duplicate observation digests', () => {
    const dup = 'f'.repeat(64);
    const rows = [
      rev('e1', 1, 0, null),
      rev('e1', 2, 1, { outcome: 'rejected', observationDigest: dup, observedAt: new Date(NOW_MS - 1000).toISOString() }),
      rev('e1', 3, 2, { outcome: 'rejected', observationDigest: dup, observedAt: new Date(NOW_MS - 900).toISOString() }),
      rev('e1', 4, 3, { outcome: 'rejected', observationDigest: 'e'.repeat(64), observedAt: new Date(NOW_MS - 800).toISOString() }),
    ];
    const { observations } = foldAutomergeCanaryEvidence(readResult(rows), { nowMs: NOW_MS });
    expect(observations).toBe(2);
  });
});

describe('automergeCanaryBacklogItems against a real store', () => {
  function activationInput(): AutoMergeCanaryActivationInput {
    return {
      repository: {
        repositoryId: digest('repo'),
        fetchDestinationDigest: digest('fetch'),
        pushDestinationDigest: digest('push'),
        baseRefDigest: digest('refs/heads/master'),
        baseOid: 'a'.repeat(40),
        headOid: 'b'.repeat(40),
      },
      policyDigest: digest('policy-v1'),
      configDigest: digest('config-v1'),
      classifierDigest: digest('classifier-v1'),
      pathDigest: digest('docs/readme.md'),
      budgets: {
        maxAdmissions: 1,
        maxMerges: 1,
        maxInFlight: 1,
        minMergeIntervalMs: 24 * 60 * 60 * 1000,
        leaseDurationMs: 10 * 60 * 1000,
        observationDurationMs: 7 * 24 * 60 * 60 * 1000,
      },
    };
  }

  function cas(state: AutoMergeCanaryStateV1): AutoMergeCanaryCas {
    return { epochId: state.epochId, revision: state.revision, attestation: state.attestation };
  }

  function evidence(
    state: AutoMergeCanaryStateV1,
    outcome: string,
    tag: string,
    mismatchFields: string[] = [],
    bindingOverride: Record<string, string> = {},
  ): AutoMergeCanaryShadowObservationInput {
    return {
      observationDigest: digest(`obs-${tag}`),
      observedAt: new Date().toISOString(),
      outcome: outcome as AutoMergeCanaryShadowObservationInput['outcome'],
      mismatchFields: mismatchFields as AutoMergeCanaryShadowObservationInput['mismatchFields'],
      repositoryId: state.repository.repositoryId,
      fetchDestinationDigest: state.repository.fetchDestinationDigest,
      pushDestinationDigest: state.repository.pushDestinationDigest,
      baseRefDigest: state.repository.baseRefDigest,
      baseOid: state.repository.baseOid,
      headOid: state.repository.headOid,
      policyDigest: state.policyDigest,
      configDigest: state.configDigest,
      classifierDigest: state.classifierDigest,
      treeOid: 'c'.repeat(40),
      fileCount: 1,
      lineCount: 2,
      reasonDigest: digest('reason'),
      pathDigest: state.pathDigest,
      casRetries: 0,
      ...bindingOverride,
    };
  }

  it('folds real signed revisions into a backlog item discoverBacklog registers once', async () => {
    const activated = activateShadow(activationInput(), { now: new Date() });
    expect(activated).toMatchObject({ ok: true });
    if (!activated.ok) throw new Error('activation failed');
    let state = activated.state;
    for (let i = 0; i < AUTOMERGE_CANARY_MIN_OBSERVATIONS; i += 1) {
      // A binding-mismatch observation must carry bindings that actually
      // differ from the epoch's activation record — the store recomputes
      // mismatchFields and rejects evidence whose list does not match.
      const appended = appendShadowObservation(
        cas(state),
        evidence(state, 'binding-mismatch', `m${i}`, ['policyDigest'], { policyDigest: digest(`policy-v2-${i}`) }),
        { now: new Date() },
      );
      expect(appended).toMatchObject({ ok: true });
      if (!appended.ok) throw new Error(`append ${i} failed: ${appended.reason}`);
      state = appended.state;
    }

    const direct = await automergeCanaryBacklogItems({ repo: REPO });
    expect(direct).toHaveLength(1);
    expect(direct[0]!.prompt).toContain('binding-mismatch');
    expect(direct[0]!.prompt).toContain('policyDigest×3');

    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const items = first.items.filter((i) => i.id.startsWith('automerge-canary-'));
    expect(items).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(items)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('automerge-canary-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('automerge-canary-'))).toHaveLength(1);
  });
});
