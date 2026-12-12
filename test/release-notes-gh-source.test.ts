import { beforeEach, describe, expect, it, vi } from 'vitest';

const gh = vi.hoisted(() => ({ runGhAsync: vi.fn(), runGhAsyncOutcome: vi.fn() }));
vi.mock('../src/core/integrations/github.js', () => ({ runGhAsync: gh.runGhAsync, runGhAsyncOutcome: gh.runGhAsyncOutcome }));

import { ghPrSource } from '../src/core/release/pr-notes.js';
import type { GhRunOutcome } from '../src/core/integrations/github.js';

const ok = (stdout: string): GhRunOutcome => ({ ok: true, stdout });
const failed = (kind: 'exit' | 'timeout' | 'spawn' | 'signal', stderr = '', status: number | null = null): GhRunOutcome =>
  ({ ok: false, failure: { kind, status, stderr } });

/**
 * The real `gh` reader behind `phm release notes --repo`. Hermetic: the two gh
 * seams are the only ones, so no test touches GitHub or spawns a process.
 */
describe('ghPrSource.mergedSince', () => {
  beforeEach(() => { gh.runGhAsync.mockReset(); gh.runGhAsyncOutcome.mockReset(); });

  it('rejects an invalid tag without calling gh', async () => {
    await expect(ghPrSource.mergedSince('ashlrai/phantom', 'bad tag!')).rejects.toThrow('Invalid release tag');
    expect(gh.runGhAsync).not.toHaveBeenCalled();
    expect(gh.runGhAsyncOutcome).not.toHaveBeenCalled();
  });

  it('reads the tag stamp, then lists merged PRs after it', async () => {
    gh.runGhAsyncOutcome.mockResolvedValueOnce(ok('2026-11-22T17:14:53Z'));
    gh.runGhAsync.mockResolvedValueOnce(JSON.stringify([
      { number: 1, title: 'feat: add search', body: '', mergedAt: '2026-11-23T00:00:00Z', files: [] },
      { number: 2, title: 'fix: old', body: '', mergedAt: '2026-11-01T00:00:00Z', files: [] },
    ]));
    const out = await ghPrSource.mergedSince('ashlrai/phantom', 'v3.30.71');
    expect(out.prs.map(pr => pr.number)).toEqual([1]);
    expect(out.complete).toBe(true);
    // The tag-stamp read is the command's first gh call: it gets the same
    // extended budget as the list read so a cold CLI cannot time out into a
    // false "cannot read the tag".
    expect(gh.runGhAsyncOutcome).toHaveBeenCalledWith(expect.any(String),
      ['api', 'repos/ashlrai/phantom/commits/v3.30.71', '--jq', '.commit.committer.date'], undefined, 60_000);
    // The files-bearing list read opts into a longer timeout than the 8 s default.
    expect(gh.runGhAsync).toHaveBeenNthCalledWith(1, expect.any(String),
      expect.arrayContaining(['pr', 'list', '--repo', 'ashlrai/phantom', '--state', 'merged']), undefined, 60_000);
  });

  it('reports a gh transport failure instead of blaming the tag', async () => {
    // gh never answers: the outcome read reports a spawn failure and the repo
    // probe fails too, so the error names the transport, not the tag.
    gh.runGhAsyncOutcome.mockResolvedValue(failed('spawn'));
    gh.runGhAsync.mockResolvedValue(null);
    await expect(ghPrSource.mergedSince('ashlrai/phantom', 'v3.30.71'))
      .rejects.toThrow('Cannot reach the repo through gh');
    expect(gh.runGhAsyncOutcome).toHaveBeenCalledTimes(1);
    expect(gh.runGhAsync).toHaveBeenCalledTimes(1);
    // The repo probe shares the extended budget: a slow probe must not read as
    // a dead transport either.
    expect(gh.runGhAsync).toHaveBeenNthCalledWith(1, expect.any(String),
      ['api', 'repos/ashlrai/phantom', '--jq', '.full_name'], undefined, 60_000);
  });

  it('keeps the tag message only when gh answers 404 and the repo reads', async () => {
    gh.runGhAsyncOutcome.mockResolvedValue(failed('exit', 'gh: Not Found (HTTP 404)', 1));
    gh.runGhAsync.mockResolvedValue('ashlrai/phantom');      // repo itself readable
    await expect(ghPrSource.mergedSince('ashlrai/phantom', 'v9.9.9'))
      .rejects.toThrow('Cannot read the release tag from GitHub; check the repo and tag');
    expect(gh.runGhAsyncOutcome).toHaveBeenCalledTimes(1);
    expect(gh.runGhAsync).toHaveBeenCalledTimes(1);
  });

  it('names a timed-out tag read instead of blaming the tag', async () => {
    // The repo probe succeeds, so gh works — but the tag lookup itself timed
    // out. The error must say the read failed, not that the tag is missing.
    gh.runGhAsyncOutcome.mockResolvedValue(failed('timeout'));
    gh.runGhAsync.mockResolvedValue('ashlrai/phantom');
    await expect(ghPrSource.mergedSince('ashlrai/phantom', 'v3.30.71'))
      .rejects.toThrow('the gh read timed out');
    expect(gh.runGhAsync).toHaveBeenCalledTimes(1);
  });

  it('names a rate-limited tag read with its HTTP status', async () => {
    gh.runGhAsyncOutcome.mockResolvedValue(failed('exit', 'gh: API rate limit exceeded (HTTP 403)', 1));
    gh.runGhAsync.mockResolvedValue('ashlrai/phantom');
    await expect(ghPrSource.mergedSince('ashlrai/phantom', 'v3.30.71'))
      .rejects.toThrow('gh answered HTTP 403');
  });

  it('does not call an unreadable gh answer a missing tag', async () => {
    // gh exited 0 but printed no date — a read failure, never "tag absent".
    gh.runGhAsyncOutcome.mockResolvedValue(ok('not-a-date'));
    gh.runGhAsync.mockResolvedValue('ashlrai/phantom');
    await expect(ghPrSource.mergedSince('ashlrai/phantom', 'v3.30.71'))
      .rejects.toThrow('gh returned no commit date');
  });

  it('reads a YYYY-MM-DD date as the merged bound with no tag lookup', async () => {
    gh.runGhAsync.mockResolvedValueOnce(JSON.stringify([
      { number: 1, title: 'feat: after', body: '', mergedAt: '2026-11-21T00:00:00Z', files: [] },
      { number: 2, title: 'fix: before', body: '', mergedAt: '2026-11-19T00:00:00Z', files: [] },
    ]));
    const out = await ghPrSource.mergedSince('ashlrai/phantom', '2026-11-20');
    expect(out.prs.map(pr => pr.number)).toEqual([1]);
    // One gh call only: the date is already the merged:>= bound, so no
    // commits/<ref> lookup runs — a date can never read as a missing tag.
    expect(gh.runGhAsync).toHaveBeenCalledTimes(1);
    expect(gh.runGhAsyncOutcome).not.toHaveBeenCalled();
    expect(gh.runGhAsync).toHaveBeenNthCalledWith(1, expect.any(String),
      expect.arrayContaining(['pr', 'list', '--repo', 'ashlrai/phantom', '--state', 'merged',
        '--search', 'merged:>=2026-11-20']), undefined, 60_000);
  });

  it('rejects an impossible date before any gh call', async () => {
    await expect(ghPrSource.mergedSince('ashlrai/phantom', '2026-13-45'))
      .rejects.toThrow('Invalid date; use YYYY-MM-DD');
    expect(gh.runGhAsync).not.toHaveBeenCalled();
    expect(gh.runGhAsyncOutcome).not.toHaveBeenCalled();
  });

  // `gh pr list` speaks GraphQL, which needs a token even for public repos.
  // When it cannot run, the reader falls back to the REST search/issues read,
  // which does not — so a signed-out contributor still gets notes, minus the
  // per-PR files that only sharpen the internal-only filter.
  const searchPage = (total: number, items: unknown[]) => JSON.stringify({ total_count: total, items });
  const hit = (number: number, mergedAt = '2026-11-21T00:00:00Z') => ({ number, title: `feat: change ${number}`, body: '', mergedAt });

  it('falls back to REST search when gh pr list cannot run, keeping notes without files', async () => {
    gh.runGhAsync
      .mockResolvedValueOnce(null)                                             // pr list: signed-out gh
      .mockResolvedValueOnce(searchPage(1, [hit(7)]));                          // search page 1
    const out = await ghPrSource.mergedSince('ashlrai/phantom', '2026-11-20');
    expect(out.complete).toBe(true);
    expect(out.prs).toEqual([{ number: 7, title: 'feat: change 7', body: '', mergedAt: '2026-11-21T00:00:00Z', files: undefined }]);
    expect(gh.runGhAsync).toHaveBeenCalledTimes(2);
    const searchArg = (gh.runGhAsync.mock.calls[1]![1] as string[])[1]!;
    expect(decodeURIComponent(searchArg)).toContain('repo:ashlrai/phantom is:pr merged:>=2026-11-20');
    expect(searchArg).toContain('search/issues?q=');
    // The fallback read shares the extended budget like every other gh read.
    expect(gh.runGhAsync).toHaveBeenNthCalledWith(2, expect.any(String), expect.any(Array), undefined, 60_000);
  });

  it('paginates the search fallback and reports a cut-off list past the cap', async () => {
    const page = (from: number) => Array.from({ length: 100 }, (_, i) => hit(from + i));
    gh.runGhAsync
      .mockResolvedValueOnce(null)                                             // pr list
      .mockResolvedValueOnce(searchPage(250, page(1)))                         // search page 1
      .mockResolvedValueOnce(searchPage(250, page(101)));                      // search page 2
    const out = await ghPrSource.mergedSince('ashlrai/phantom', '2026-11-20');
    expect(out.prs).toHaveLength(200);
    expect(out.complete).toBe(false);
    expect(gh.runGhAsync).toHaveBeenCalledTimes(3);
    const secondPage = (gh.runGhAsync.mock.calls[2]![1] as string[])[1]!;
    expect(secondPage).toContain('page=2');
  });

  it('resolves {owner}/{repo} before searching when the repo is the current clone', async () => {
    gh.runGhAsync
      .mockResolvedValueOnce(null)                                             // pr list (no --repo)
      .mockResolvedValueOnce('ashlrai/phantom')                                // repos/{owner}/{repo}
      .mockResolvedValueOnce(searchPage(1, [hit(3)]));
    const out = await ghPrSource.mergedSince(undefined, '2026-11-20');
    expect(out.prs.map(pr => pr.number)).toEqual([3]);
    expect(gh.runGhAsync).toHaveBeenNthCalledWith(2, expect.any(String),
      ['api', 'repos/{owner}/{repo}', '--jq', '.full_name'], undefined, 60_000);
    const searchArg = (gh.runGhAsync.mock.calls[2]![1] as string[])[1]!;
    expect(decodeURIComponent(searchArg)).toContain('repo:ashlrai/phantom');
  });

  it('names a signed-out or unreachable gh when both PR reads fail', async () => {
    gh.runGhAsync
      .mockResolvedValueOnce(null)   // pr list
      .mockResolvedValueOnce(null)   // search page 1
      .mockResolvedValueOnce(null);  // gh api user probe: no auth at all
    await expect(ghPrSource.mergedSince('ashlrai/phantom', '2026-11-20'))
      .rejects.toThrow('gh cannot reach GitHub');
    expect(gh.runGhAsync).toHaveBeenNthCalledWith(3, expect.any(String),
      ['api', 'user', '--jq', '.login'], undefined, 60_000);
  });

  it('keeps the generic read error when gh authenticates but both reads fail', async () => {
    gh.runGhAsync
      .mockResolvedValueOnce(null)              // pr list
      .mockResolvedValueOnce('{not json')       // search page 1: unparseable
      .mockResolvedValueOnce('masonwyatt23');   // gh api user: auth works
    await expect(ghPrSource.mergedSince('ashlrai/phantom', '2026-11-20'))
      .rejects.toThrow('Cannot read merged PRs from GitHub');
    expect(gh.runGhAsync).toHaveBeenCalledTimes(3);
  });
});
