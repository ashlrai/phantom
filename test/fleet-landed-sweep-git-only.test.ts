import { describe, expect, it } from 'vitest';
import { gitOnlyLanded } from '../src/core/fleet/landed-git-only.js';
import type { GitRunner } from '../src/core/verse/git-ops.js';

const sha = 'a'.repeat(40);
function runner(missing: 'none' | 'fetch' | 'base' = 'none'): GitRunner {
  return async (_bin, args) => {
    const cmd = args[0];
    const code = (cmd === 'fetch' && missing === 'fetch') || (cmd === 'rev-parse' && missing === 'base') ? 1 : 0;
    const stdout = cmd === 'rev-parse' ? (args[1] === '--is-shallow-repository' ? 'false' : sha) : cmd === 'for-each-ref' ? 'refs/heads/contained\nrefs/heads/diverged\n' : cmd === 'rev-list' ? (args[2]?.endsWith('diverged') ? '2\n' : '0\n') : '';
    return { code, stdout, stderr: 'secret stderr', missing: false, timedOut: false, truncated: false };
  };
}
describe('branch containment', () => {
  it('binds contained and diverged branches to the fetched SHA', async () => {
    expect(await gitOnlyLanded({ git: runner(), fetch: true })).toEqual({ state: 'ok', baseSha: sha, branches: [
      { name: 'refs/heads/contained', ahead: 0, contained: true }, { name: 'refs/heads/diverged', ahead: 2, contained: false },
    ] });
  });
  it('reports missing remote or base as unknown', async () => {
    for (const missing of ['fetch', 'base'] as const) expect((await gitOnlyLanded({ git: runner(missing), fetch: true })).state).toBe('unknown');
  });
  it('does not invoke git for a dry run', async () => {
    expect(await gitOnlyLanded({ git: () => { throw Error('called'); } })).toEqual({ state: 'unknown', reason: 'base not refreshed' });
  });
  describe('concurrent fetch coalescing', () => {
    function counting(failFetches = 0) {
      const calls: { cwd?: string; cmd: string }[] = [];
      let fetches = 0;
      const inner = runner();
      const git: GitRunner = async (bin, args, o) => {
        calls.push({ cwd: o?.cwd, cmd: args[0]! });
        await new Promise(r => setTimeout(r, 5));
        if (args[0] === 'fetch' && fetches++ < failFetches) return { code: 1, stdout: '', stderr: '', missing: false, timedOut: false, truncated: false };
        return inner(bin, args, o);
      };
      return { git, calls, fetchCount: () => calls.filter(c => c.cmd === 'fetch').length };
    }
    it('runs one fetch for concurrent callers on the same repository', async () => {
      const c = counting();
      const results = await Promise.all([1, 2, 3].map(() => gitOnlyLanded({ git: c.git, repoDir: '/r/a', fetch: true })));
      expect(c.fetchCount()).toBe(1);
      expect(results[1]).toEqual(results[0]);
      expect(results[0].state).toBe('ok');
    });
    it('does not share across repositories', async () => {
      const c = counting();
      await Promise.all(['/r/a', '/r/b'].map(repoDir => gitOnlyLanded({ git: c.git, repoDir, fetch: true })));
      expect(c.calls.filter(x => x.cmd === 'fetch').map(x => x.cwd).sort()).toEqual(['/r/a', '/r/b']);
    });
    it('recovers after a failed fetch instead of caching it', async () => {
      const c = counting(1);
      const first = await gitOnlyLanded({ git: c.git, repoDir: '/r/a', fetch: true });
      expect(first).toEqual({ state: 'unknown', reason: 'base refresh failed' });
      expect((await gitOnlyLanded({ git: c.git, repoDir: '/r/a', fetch: true })).state).toBe('ok');
      expect(c.fetchCount()).toBe(2);
    });
    it('turns a throwing runner into unknown and clears the slot', async () => {
      let boom = true;
      const inner = runner();
      const git: GitRunner = async (b, a, o) => { if (boom) throw Error('spawn'); return inner(b, a, o); };
      expect((await gitOnlyLanded({ git, repoDir: '/r/a', fetch: true })).state).toBe('unknown');
      boom = false;
      expect((await gitOnlyLanded({ git, repoDir: '/r/a', fetch: true })).state).toBe('ok');
    });
  });
});
