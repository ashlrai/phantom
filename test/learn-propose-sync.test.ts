import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { proposeHarnessChanges, type ProposeOptions } from '../src/core/learn/propose.js';
import { syncHarnessProposals } from '../src/core/learn/propose-sync.js';
import type { LaneHealthV1 } from '../src/core/fleet/lane-health.js';

// Same boundary as learn-propose.test.ts: the harness store is read as a
// file, never through the Tier-1 registry module, so this suite stays out
// of the owner lane.
const harnessDir = (): string => join(homedir(), '.ashlr', 'learn', 'harness');
const loadHarnessState = (): {
  hypotheses: { id: string }[];
  experiments: { id: string; status: string }[];
  activeId: string | null;
} => JSON.parse(readFileSync(join(harnessDir(), 'state.json'), 'utf8'));

const NOW = new Date('2026-11-27T12:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number): string => new Date(NOW.getTime() - daysAgo * DAY).toISOString();

function rows(spec: { n: number; lane: string; tier: string; state: string; reason?: string; daysAgo?: number; prefix: string }): string[] {
  return Array.from({ length: spec.n }, (_, i) => JSON.stringify({
    job: `${spec.prefix}-${i}`, lane: spec.lane, tier: spec.tier, outcome: spec.state, reason: spec.reason, ts: at(spec.daysAgo ?? 1),
  }));
}

/** Two failure clusters at the evidence floor plus merges that must not cluster. */
const LEDGER = [
  ...rows({ n: 4, lane: 'claude', tier: 'work', state: 'FAILED', reason: 'timed out after 40m', prefix: 'a' }),
  ...rows({ n: 3, lane: 'codex', tier: 'work', state: 'EMPTY', prefix: 'b' }),
  ...rows({ n: 6, lane: 'claude', tier: 'work', state: 'MERGED', prefix: 'm' }),
].join('\n');

const proposeFrom = (ledger: string, now: Date) =>
  (o: ProposeOptions) => proposeHarnessChanges({ ...o, jobsText: ledger, eventsText: null, now });

beforeEach(() => {
  rmSync(harnessDir(), { recursive: true, force: true });
});

describe('learn propose sync: daemon cadence feed', () => {
  it('records dry-run hypotheses as OPEN and dedupes repeat passes by content-stable id', async () => {
    const seenApply: (boolean | undefined)[] = [];
    const propose = (o: ProposeOptions) => {
      seenApply.push(o.apply);
      return proposeFrom(LEDGER, NOW)(o);
    };
    const first = await syncHarnessProposals({ now: () => NOW, propose });
    expect(first.state).toBe('ok');
    expect(first.jobs).toBe(4 + 3 + 6);
    expect(first.failed).toBe(7);
    expect(first.merged).toBe(6);
    expect(first.proposed).toBeGreaterThan(0);
    expect(first.recorded).toBe(first.proposed);
    expect(first.refused).toBe(0);
    // The OPEN pool depth the pass finished with — this pass's own
    // accepted hypotheses included, read back from the real store.
    expect(first.openHypotheses).toBe(first.recorded);
    // The fold's per-source read states ride the result for the pass journal.
    expect(first.sources?.jobs).toEqual({ state: 'read', truncated: false });
    expect(first.sources?.dispatchEvents).toEqual({ state: 'missing', truncated: false });
    // No lane-health snapshot was supplied: clusters scored on engine shares.
    expect(first.laneHealthKnown).toBe(false);
    // The sync is a dry run: it must never hand a hypothesis to --apply.
    expect(seenApply).toEqual([false]);

    const state = loadHarnessState();
    expect(state.hypotheses).toHaveLength(first.recorded);
    expect(state.hypotheses.every((h) => /^loop-[0-9a-f]{10}$/.test(h.id))).toBe(true);
    // DATA-only: no experiment was queued and nothing was adopted.
    expect(state.experiments).toEqual([]);
    expect(state.activeId).toBeNull();

    // A later cadence pass over the same evidence derives the same
    // loop-<digest> ids and is refused 'already recorded' — the OPEN pool
    // does not accumulate daily duplicates of one cluster.
    const later = new Date(NOW.getTime() + 2 * DAY);
    const second = await syncHarnessProposals({ now: () => later, propose: proposeFrom(LEDGER, later) });
    expect(second.state).toBe('ok');
    expect(second.proposed).toBe(first.proposed);
    expect(second.recorded).toBe(0);
    expect(second.refused).toBe(second.proposed);
    // Every re-derived hypothesis was refused 'already recorded': the
    // standing pool is unchanged — recorded=0 against a full pool, not
    // against thin evidence.
    expect(second.openHypotheses).toBe(first.recorded);
    expect(loadHarnessState().hypotheses).toHaveLength(first.recorded);
  });

  it('writes nothing when the window has no failure evidence', async () => {
    const res = await syncHarnessProposals({ now: () => NOW, propose: proposeFrom('', NOW) });
    expect(res.state).toBe('ok');
    expect(res.jobs).toBe(0);
    expect(res.proposed).toBe(0);
    expect(res.recorded).toBe(0);
    // No store exists: the empty registry is the honest empty pool — 0,
    // never null and never a guessed count.
    expect(res.openHypotheses).toBe(0);
    expect(existsSync(harnessDir())).toBe(false);
  });

  it('reports the OPEN pool depth through the openCount seam, null when unobserved', async () => {
    const measured = await syncHarnessProposals({
      now: () => NOW, propose: proposeFrom(LEDGER, NOW), openCount: () => 7,
    });
    expect(measured.state).toBe('ok');
    expect(measured.openHypotheses).toBe(7);
    // A throwing or absent-reading store is unknown, never a guessed count.
    const dark = await syncHarnessProposals({
      now: () => NOW, propose: proposeFrom(LEDGER, NOW), openCount: () => null,
    });
    expect(dark.state).toBe('ok');
    expect(dark.openHypotheses).toBeNull();
    const throwing = await syncHarnessProposals({
      now: () => NOW, propose: proposeFrom(LEDGER, NOW),
      openCount: () => { throw new Error('store exploded'); },
    });
    expect(throwing.state).toBe('ok');
    expect(throwing.openHypotheses).toBeNull();
  });

  it('counts record refusals without failing the pass', async () => {
    let seen = 0;
    const res = await syncHarnessProposals({
      now: () => NOW,
      propose: proposeFrom(LEDGER, NOW),
      record: (hyps) => {
        seen = hyps.length;
        return { accepted: [], refused: hyps.map(() => ({ id: null, reason: 'the harness store is busy (lock not acquired)' })) };
      },
    });
    expect(res.state).toBe('ok');
    expect(res.proposed).toBeGreaterThan(0);
    expect(seen).toBe(res.proposed);
    expect(res.recorded).toBe(0);
    expect(res.refused).toBe(res.proposed);
    // The store was never touched: no state file exists.
    expect(existsSync(harnessDir())).toBe(false);
  });

  it('surfaces a failed pass as state error and never throws', async () => {
    const res = await syncHarnessProposals({
      now: () => NOW,
      propose: async () => { throw new Error('ledger exploded'); },
    });
    expect(res.state).toBe('error');
    expect(res.error).toContain('ledger exploded');
    expect(res.jobs).toBe(0);
    expect(res.recorded).toBe(0);
    // A pass that never reached the fold reports no source states — unknown stays unknown.
    expect(res.sources).toBeUndefined();
  });

  it('honors an aborted signal before reading anything', async () => {
    let called = 0;
    const res = await syncHarnessProposals({
      signal: AbortSignal.abort(),
      propose: async () => { called += 1; throw new Error('unreachable'); },
    });
    expect(res.state).toBe('ok');
    expect(called).toBe(0);
  });

  it('reports laneHealthKnown when a lane-health snapshot reaches the fold', async () => {
    const laneHealth: LaneHealthV1 = {
      schema: 'lanes.health.v1',
      readOnly: true,
      generatedAt: NOW.toISOString(),
      window: { hours: 12, since: at(1), until: NOW.toISOString() },
      commit: null,
      lanes: [{
        lane: 'claude-cli', calls: 8, errorRate: 0.25,
        latencyP50Ms: null, latencyP95Ms: null, commit: null, stuck: [],
      }],
    };
    let seen: LaneHealthV1 | null | undefined;
    const res = await syncHarnessProposals({
      now: () => NOW,
      laneHealth,
      propose: async (o) => {
        seen = o.laneHealth;
        return proposeFrom(LEDGER, NOW)(o);
      },
    });
    expect(res.state).toBe('ok');
    expect(seen).toBe(laneHealth);
    expect(res.laneHealthKnown).toBe(true);
  });
});
