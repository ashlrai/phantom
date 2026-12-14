/**
 * `phm node withdraw --json` `next` names the retry a `held` answer defers.
 * A held withdraw reports a live claim still owning the job — the producer's
 * cancel is deferred, not denied — and the claim resolves one of two ways:
 * the job completes (withdraw then reads `completed`) or the lease lapses at
 * `expiresAt` (withdraw then fences it). The reply already carries
 * `claimedBy`/`expiresAt`; `next` names the command itself — the same
 * `phm node withdraw` the doc prescribes ("run the same command again") — so a
 * scripted producer drives the retry loop off the reply instead of
 * reconstructing argv, the same self-describing `next` pull's renew, complete's
 * and release's pulls and join's beat carry. A withdraw that is not held —
 * `withdrawn`, `completed` or `absent` — names no `next`: there is no deferred
 * retry to prescribe.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { ProviderBinaryDeps } from '../src/core/drive/nodes/provider-binary.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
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
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);
afterEach(() => vi.restoreAllMocks());

/** No agent-CLI binary exists: explicit --caps build is not an agent CLI anyway. */
const none: ProviderBinaryDeps = { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false };
/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';

describe('phm node withdraw --json next', () => {
  it('names the withdraw retry on a held answer and none on a terminal one', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      const session = lastJson(lines).session as number;

      // Claim j1 live so withdraw reads held; j2 stays pending so withdraw
      // fences it outright — the two answers side by side pin the `next`
      // boundary: only the deferred state names a retry.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const claim = lastJson(lines).claim as { jobId: string; token: number; leaderToken: number };
      expect(claim.jobId).toBe('j1');

      lines.length = 0;
      expect(await cmdNodeFleet('withdraw', ['--job', 'j1', '--owner', 'acme', '--json'], deps)).toBe(0);
      const held = lastJson(lines);
      expect(held).toMatchObject({ jobId: 'j1', state: 'held', claimedBy: 'n' });
      expect(typeof held.expiresAt).toBe('number');
      // The deferred retry is the same command the doc prescribes, spelled
      // with the job and owner the reply already reports.
      expect(held.next).toBe('phm node withdraw --job j1 --owner acme');

      lines.length = 0;
      expect(await cmdNodeFleet('withdraw', ['--job', 'j2', '--owner', 'acme', '--json'], deps)).toBe(0);
      const withdrawn = lastJson(lines);
      expect(withdrawn).toMatchObject({ jobId: 'j2', state: 'withdrawn' });
      expect(withdrawn).not.toHaveProperty('next');
    } finally { vi.restoreAllMocks(); }
  });
});
