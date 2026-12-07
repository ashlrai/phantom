/**
 * `phm node status`/`list`/`plan` text diagnostics share ONE registry snapshot.
 *
 * Every DriveNodes read is a store transaction, and on the local store each
 * transaction is a lock, a read and a write+fsync. The rejoin, stale-beat,
 * auth-beat, plan-empty, secrets and expired-node hints used to snapshot (or
 * nodeProfile) independently — a status render naming several hints paid one
 * transaction apiece. They now resolve lazily through a single shared
 * snapshot, so a diagnostic-rich status costs the view's own reads plus one.
 * This suite counts store transactions to pin that: a status that fires the
 * rejoin, stale-beat and auth-beat hints performs exactly one more transaction
 * than the same view with no diagnostics, not one per hint.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class CountingStore implements NodesStore {
  state = emptyState();
  txns = 0;
  transaction<T>(fn: (state: NodesState) => T): T {
    this.txns++;
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}

const version = () => '3.30.89';

/** Store transactions one `status` text render performs, diagnostics included. */
async function statusTxns(store: CountingStore, now: () => number, owner = 'acme'): Promise<number> {
  store.txns = 0;
  await cmdNodeFleet('status', ['--owner', owner], { store, now, phmVersion: version });
  return store.txns;
}

describe('status diagnostics share one registry snapshot', () => {
  it('pays one extra transaction for rejoin+stale+auth hints, not one per hint', async () => {
    const lines = capture();
    try {
      // Baseline: a single clean live node fires no diagnostic, so its status
      // render is the view's own reads only.
      const clean = new CountingStore();
      const cleanNow = 1_000_000;
      {
        const nodes = () => new DriveNodes(clean, { now: () => cleanNow });
        executeNodeFleet('join', ['--node', 'fresh', '--owner', 'acme'], nodes());
      }
      const baseline = await statusTxns(clean, () => cleanNow);

      // Diagnostic store: 'old' expires untouched (rejoin hint) and 'stalegh'
      // is renewed claim-only until its heartbeat ages past the router's
      // freshness window while a missing gh verdict fences gh jobs — so the
      // render fires the rejoin, stale-beat and auth-beat hints together.
      const store = new CountingStore();
      let now = 1_000_000;
      const nodes = () => new DriveNodes(store, { now: () => now });
      executeNodeFleet('join', ['--node', 'old', '--owner', 'acme'], nodes());
      // 'solo' is a cap only stalegh advertises, so j1 can route nowhere else
      // while 'old' is still live at pull time.
      const s = executeNodeFleet('join', ['--node', 'stalegh', '--owner', 'acme', '--caps', 'gh,solo'], nodes()) as { session: number };
      // Record the missing gh verdict at join time, before the heartbeat ages.
      executeNodeFleet('beat', ['--node', 'stalegh', '--session', String(s.session), '--auth', 'missing'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'solo'], nodes());
      const pulled = executeNodeFleet('pull', ['--node', 'stalegh', '--session', String(s.session)], nodes()) as
        { claim: { token: number; leaderToken: number } };
      const lease = ['--job', 'j1', '--node', 'stalegh', '--session', String(s.session),
        '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
      // Renew-only cadence: session and claim stay live, heartbeatAt stays at
      // the join — past NODE_OFFLINE_MS the node reads live but routing-dead,
      // and 'old' (never renewed) has long expired.
      for (let i = 0; i < 13; i++) {
        now += 25_000;
        expect(executeNodeFleet('renew', lease, nodes())['expiresAt']).toEqual(expect.any(Number));
      }
      lines.length = 0;
      const diagnostic = await statusTxns(store, () => now);

      // The three hint families resolve through one shared snapshot: the
      // diagnostic render costs the view's reads plus exactly one, where the
      // per-hint reads it replaced cost one apiece (plus a nodeProfile per
      // expired node).
      // Since #12423 every text status/list render takes that one snapshot for
      // the local-lane staleness note, so the clean baseline already pays it
      // and the three hint families add nothing on top.
      expect(diagnostic).toBe(baseline);

      // And the hints themselves still render — the shared read changed how
      // many times the store is touched, never what the operator is told.
      const text = lines.join('\n');
      expect(text).toContain('run: phm node beat --node stalegh');
      expect(text).toContain('phm node join --node old');
    } finally { vi.restoreAllMocks(); }
  });
});
