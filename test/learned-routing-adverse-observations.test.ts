/**
 * learned-routing-adverse-observations.test.ts — post-merge adverse
 * observations in the learned engine/model scorers, with the post-merge
 * credit-release gate OPEN.
 *
 * m240.learned-routing.test.ts covers the same fold while
 * POST_MERGE_CREDIT_OPERATIONAL_RELEASE stays false (ship credit structurally
 * zero, so only the reject direction is observable). This suite simulates the
 * ops gate opening — hasReleasedPostMergeCredit answers true for the fixture's
 * release label, exactly like a correctly-signed token would — so the merged
 * ship-credit path is live and the adverse-observation VETO is what removes
 * it. That veto is required correctness for the day the gate opens: without
 * it a merged-then-reverted proposal would keep full ship credit.
 *
 * Honesty rules under test:
 *  - deterministic 'reverted'/'regressed' observations bound to the
 *    proposal's authenticated merge commit veto ship credit AND count as one
 *    reject sample;
 *  - heuristic 'regressed' and 'followed-up' rows never count;
 *  - an observation about a different merge commit never joins;
 *  - producer-attributed scores (buildProducerScores) behave identically.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const realized = vi.hoisted(() => ({
  times: new Map<string, string>(),
  producers: new Map<string, { engineModel: string; workSource: string; provenanceValid?: boolean }>(),
  mergeCommitOids: new Map<string, string>(),
}));

vi.mock('../src/core/inbox/realized-merge.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/inbox/realized-merge.js')>();
  return { ...real, authenticatedRealizedMergeOf: real.realizedMergeOf };
});

vi.mock('../src/core/foundry/provenance.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/foundry/provenance.js')>();
  return {
    ...real,
    verifyProvenance: (proposal: { provenanceSig?: string }) => ({
      ok: proposal.provenanceSig === 'test-provenance',
    }),
    verifyProducerProvenanceV2: (proposal: { provenanceSig?: string }) => ({
      ok: proposal.provenanceSig === 'test-provenance',
    }),
  };
});

vi.mock('../src/core/run/engines.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/run/engines.js')>();
  return {
    ...real,
    engineInstalled: () => true,
  };
});

// Gate-open simulation: the fixture's merged rows carry the bare release
// label; a correctly-signed token would verify true the same way while every
// other labelBasis still answers false (m356 precedent).
vi.mock('../src/core/fleet/post-merge-credit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/fleet/post-merge-credit.js')>();
  return {
    ...real,
    hasReleasedPostMergeCredit: (labelBasis: unknown) =>
      labelBasis === 'post-merge-credit-release-v1',
  };
});

vi.mock('../src/core/inbox/store.js', () => {
  const listProposals = () => {
    const ids = new Set([...realized.producers.keys(), ...realized.times.keys()]);
    return [...ids].map((id) => {
      const producer = realized.producers.get(id);
      const observedAt = realized.times.get(id);
      return {
        ...producer,
        id,
        repo: '/tmp/test-repo',
        origin: 'backlog',
        kind: 'patch',
        title: id,
        summary: 'adverse-observation fixture',
        diff: 'diff --git a/a b/a',
        diffHash: 'd'.repeat(64),
        provenanceSig: producer?.provenanceValid === false
          ? 'invalid-provenance'
          : 'test-provenance',
        producerProvenanceVersion: 2,
        producerProvenanceSig: 'test-producer-provenance',
        workItemId: `test-repo:${producer?.workSource ?? 'unknown'}:${id}`,
        status: observedAt ? 'applied' : 'pending',
        createdAt: new Date().toISOString(),
        ...(observedAt ? { realizedMerge: {
          schemaVersion: 1,
          source: 'local-default-branch',
          base: 'main',
          baseBeforeOid: '1'.repeat(40),
          proposalHeadOid: '2'.repeat(40),
          mergeCommitOid: realized.mergeCommitOids.get(id) ?? '3'.repeat(40),
          observedAt,
        }} : {}),
      };
    });
  };
  return {
    listProposals,
    listProposalsDetailed: () => ({
      proposals: listProposals(),
      sourceState: realized.producers.size > 0 ? 'healthy' : 'missing',
      sourcePresent: realized.producers.size > 0,
      complete: true,
      stopReasons: [],
      filesDiscovered: realized.producers.size,
      filesRead: realized.producers.size,
      bytesRead: 0,
      invalidFiles: 0,
      unreadableFiles: 0,
    }),
  };
});

let origHome: string | undefined;
let origAshlrHome: string | undefined;
let tmpHome: string;

beforeEach(() => {
  origHome = process.env['HOME'];
  origAshlrHome = process.env['ASHLR_HOME'];
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lradv-test-'));
  process.env['HOME'] = tmpHome;
  process.env['ASHLR_HOME'] = path.join(tmpHome, '.ashlr');
  // writeDecisions' recursive mkdir would leave .ashlr at 0755, which the
  // post-merge observation ledger's private-directory check rejects; the real
  // store is owner-only, so create it correctly up front.
  fs.mkdirSync(process.env['ASHLR_HOME'], { recursive: true, mode: 0o700 });
  realized.times.clear();
  realized.producers.clear();
  realized.mergeCommitOids.clear();
});

afterEach(() => {
  if (origHome !== undefined) process.env['HOME'] = origHome;
  else delete process.env['HOME'];
  if (origAshlrHome !== undefined) process.env['ASHLR_HOME'] = origAshlrHome;
  else delete process.env['ASHLR_HOME'];
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

import {
  buildEngineScores,
  buildProducerScores,
  LEARNED_ROUTING_MIN_SAMPLES,
} from '../src/core/run/learned-router.js';
import { recordPostMergeObservation } from '../src/core/fleet/post-merge-observations.js';

function writeDecisions(
  entries: Array<{
    proposalId: string;
    action: string;
    engine?: string;
    model?: string;
    verdict?: string;
    labelBasis?: string;
    ts?: string;
  }>,
): void {
  for (const e of entries) {
    if (!e.engine || (e.action !== 'proposed' && e.action !== 'judged')) continue;
    const source = e.proposalId.split(':')[1] ?? '*';
    if (!realized.producers.has(e.proposalId)) {
      realized.producers.set(e.proposalId, {
        engineModel: `${e.engine}:${e.model ?? 'unknown'}`,
        workSource: source,
      });
    }
  }
  const dir = path.join(tmpHome, '.ashlr', 'decisions');
  fs.mkdirSync(dir, { recursive: true });
  const byDay = new Map<string, string[]>();
  for (const e of entries) {
    const ts = e.ts ?? new Date().toISOString();
    const line = JSON.stringify({
      ts,
      proposalId: e.proposalId,
      action: e.action,
      ...(e.engine !== undefined ? { engine: e.engine } : {}),
      ...(e.model !== undefined ? { model: e.model } : {}),
      ...(e.verdict !== undefined ? { verdict: e.verdict } : {}),
      ...(e.labelBasis !== undefined ? { labelBasis: e.labelBasis } : {}),
    });
    const day = ts.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), line]);
    if (e.action === 'merged') {
      realized.times.set(e.proposalId, ts);
    }
  }
  for (const [day, lines] of byDay) {
    fs.writeFileSync(path.join(dir, `${day}.jsonl`), lines.join('\n') + '\n', 'utf8');
  }
}

/** N judged-ship proposals with released-merge rows — full ship credit while the gate is open. */
function mergedShipCohort(n: number, tsMs: number): string[] {
  const ts = new Date(tsMs).toISOString();
  const entries: Parameters<typeof writeDecisions>[0] = [];
  for (let i = 0; i < n; i += 1) {
    const proposalId = `test-repo:issue:adv${i}`;
    entries.push(
      { proposalId, action: 'judged', engine: 'claude', model: 'opus', verdict: 'ship', ts },
      {
        proposalId,
        action: 'merged',
        verdict: 'applied',
        labelBasis: 'post-merge-credit-release-v1',
        ts,
      },
    );
  }
  writeDecisions(entries);
  return [...realized.times.keys()];
}

function assignCommits(proposalIds: string[]): string[] {
  return proposalIds.map((pid, i) => {
    const commit = (i + 1).toString(16).padStart(40, '0');
    realized.mergeCommitOids.set(pid, commit);
    return commit;
  });
}

function recordAdverse(
  proposalId: string,
  mergeCommit: string,
  outcome: 'reverted' | 'regressed' | 'followed-up',
  confidence: 'deterministic' | 'heuristic',
  observedAt: string,
): void {
  const result = recordPostMergeObservation({
    observedAt,
    outcome,
    basis: outcome === 'reverted' ? 'git-revert-reference'
      : outcome === 'regressed' ? 'bisect-first-bad' : 'overlapping-fix',
    confidence,
    repo: '/tmp/test-repo',
    proposalId,
    mergeCommit,
    observedHead: '4'.repeat(40),
  });
  expect(result.recorded).toBe(1);
}

describe('learned scores — adverse post-merge observations (credit gate open)', () => {
  it('vetoes ship credit and counts one reject per deterministically-adverse merge', () => {
    const now = Date.now();
    const n = LEARNED_ROUTING_MIN_SAMPLES + 1;
    const proposalIds = mergedShipCohort(n, now - 120_000);
    const commits = assignCommits(proposalIds);

    // Gate-open baseline: released merges earn full ship credit.
    const before = buildEngineScores('issue', now).get('claude:opus');
    expect(before).toBeDefined();
    expect(before!.score).toBeGreaterThan(0.9);
    expect(before!.samples).toBeGreaterThanOrEqual(LEARNED_ROUTING_MIN_SAMPLES);

    const observedAt = new Date(now - 60_000).toISOString();
    proposalIds.forEach((pid, i) => {
      recordAdverse(pid, commits[i]!, i % 2 === 0 ? 'reverted' : 'regressed', 'deterministic', observedAt);
    });

    const after = buildEngineScores('issue', now).get('claude:opus');
    expect(after).toBeDefined();
    expect(after!.score).toBe(0);
    expect(after!.samples).toBeGreaterThanOrEqual(LEARNED_ROUTING_MIN_SAMPLES);
    expect(after!.samples).toBeLessThan(n * 1.5);
  });

  it('keeps ship credit for heuristic and followed-up observations', () => {
    const now = Date.now();
    const n = LEARNED_ROUTING_MIN_SAMPLES + 1;
    const proposalIds = mergedShipCohort(n, now - 120_000);
    const commits = assignCommits(proposalIds);
    const observedAt = new Date(now - 60_000).toISOString();
    proposalIds.forEach((pid, i) => {
      if (i % 2 === 0) {
        recordAdverse(pid, commits[i]!, 'regressed', 'heuristic', observedAt);
      } else {
        recordAdverse(pid, commits[i]!, 'followed-up', 'heuristic', observedAt);
      }
    });

    const entry = buildEngineScores('issue', now).get('claude:opus');
    expect(entry).toBeDefined();
    expect(entry!.score).toBeGreaterThan(0.9);
  });

  it('keeps ship credit when the observation binds a different merge commit', () => {
    const now = Date.now();
    const n = LEARNED_ROUTING_MIN_SAMPLES + 1;
    const proposalIds = mergedShipCohort(n, now - 120_000);
    assignCommits(proposalIds);
    const observedAt = new Date(now - 60_000).toISOString();
    for (const pid of proposalIds) {
      recordAdverse(pid, 'f'.repeat(40), 'reverted', 'deterministic', observedAt);
    }

    const entry = buildEngineScores('issue', now).get('claude:opus');
    expect(entry).toBeDefined();
    expect(entry!.score).toBeGreaterThan(0.9);
  });

  it('applies the same veto and reject fold to producer-attributed scores', () => {
    const now = Date.now();
    const n = LEARNED_ROUTING_MIN_SAMPLES + 1;
    const proposalIds = mergedShipCohort(n, now - 120_000);
    const commits = assignCommits(proposalIds);

    const before = buildProducerScores('issue', now).get('claude:opus');
    expect(before).toBeDefined();
    expect(before!.score).toBeGreaterThan(0.9);

    const observedAt = new Date(now - 60_000).toISOString();
    for (const [i, pid] of proposalIds.entries()) {
      recordAdverse(pid, commits[i]!, 'reverted', 'deterministic', observedAt);
    }

    const after = buildProducerScores('issue', now).get('claude:opus');
    expect(after).toBeDefined();
    expect(after!.score).toBe(0);
    expect(after!.samples).toBeGreaterThanOrEqual(LEARNED_ROUTING_MIN_SAMPLES);
  });
});
