import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdImprove } from '../src/cli/improve.js';
import { appendProposalPr, gatherProposals, latestProposalPrs, openProposalPr, proposalPrState, readProposalPrs, type ProposalPrRecord } from '../src/core/improve/loop.js';
import { defaultStewardPolicy, runSteward } from '../src/core/steward/disk.js';

vi.mock('../src/core/improve/loop.js', () => ({
  gatherProposals: vi.fn(() => []), openProposalPr: vi.fn(), renderProposal: vi.fn(), proposalPrState: vi.fn(() => 'unknown'),
  appendProposalPr: vi.fn(() => true), readProposalPrs: vi.fn(() => []), latestProposalPrs: vi.fn(() => new Map()),
}));
vi.mock('../src/core/steward/disk.js', () => ({ defaultStewardPolicy: vi.fn(), runSteward: vi.fn() }));
beforeEach(() => {
  vi.mocked(proposalPrState).mockReturnValue('unknown');
  vi.mocked(readProposalPrs).mockReturnValue([]);
  vi.mocked(latestProposalPrs).mockReturnValue(new Map());
  vi.mocked(appendProposalPr).mockReturnValue(true);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const rec = (url: string) => ({ url }) as ProposalPrRecord;

describe('improvement CLI protected merge boundary', () => {
  it('refuses auto-merge before gathering local context or scanning disk', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdImprove(['propose', '--open-pr', '--repo', '/unused', '--auto-merge'])).toBe(2);
    expect(gatherProposals).not.toHaveBeenCalled();
    expect(defaultStewardPolicy).not.toHaveBeenCalled();
    expect(runSteward).not.toHaveBeenCalled();
    expect(openProposalPr).not.toHaveBeenCalled();
  });
});

describe('improvement CLI --json with --open-pr', () => {
  const proposal = { id: 'p1' } as unknown as ReturnType<typeof gatherProposals>[number];

  it('prints one JSON object listing opened PRs instead of bare PR lines', async () => {
    vi.mocked(gatherProposals).mockReturnValueOnce([proposal]);
    vi.mocked(openProposalPr).mockReturnValueOnce('https://example.invalid/pr/1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdImprove(['propose', '--open-pr', '--repo', '/unused', '--json'])).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({ opened: [{ id: 'p1', pr: 'https://example.invalid/pr/1' }], skipped: [] });
  });

  it('reports a failed PR and a missing --repo as JSON errors with non-zero exits', async () => {
    vi.mocked(gatherProposals).mockReturnValueOnce([proposal]).mockReturnValueOnce([proposal]);
    vi.mocked(openProposalPr).mockImplementationOnce(() => { throw new Error('no origin'); });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdImprove(['propose', '--open-pr', '--repo', '/unused', '--json'])).toBe(1);
    expect(await cmdImprove(['propose', '--open-pr', '--json'])).toBe(2);
    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls.map((call) => JSON.parse(String(call[0])) as unknown)).toEqual([
      { opened: [], skipped: [], error: 'p1: no origin' },
      { opened: [], skipped: [], error: '--open-pr needs --repo <checkout>' },
    ]);
  });
});

describe('improvement CLI opened-PR journal', () => {
  const recorded = { id: 'aaaaaaaaaa', title: 'T', kind: 'declined-handoffs' } as unknown as ReturnType<typeof gatherProposals>[number];
  const fresh = { id: 'bbbbbbbbbb', title: 'U', kind: 'steward-retention' } as unknown as ReturnType<typeof gatherProposals>[number];

  it('annotates plain propose output with the recorded PR url', async () => {
    vi.mocked(latestProposalPrs).mockReturnValue(new Map([['aaaaaaaaaa', rec('https://github.com/o/r/pull/9')]]));
    vi.mocked(gatherProposals).mockReturnValueOnce([recorded, fresh]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdImprove(['propose', '--json'])).toBe(0);
    const out = JSON.parse(String(log.mock.calls[0]?.[0])) as Array<Record<string, unknown>>;
    expect(out[0]).toMatchObject({ id: 'aaaaaaaaaa', openedPr: 'https://github.com/o/r/pull/9' });
    expect(out[1]).not.toHaveProperty('openedPr');
  });

  it('skips --open-pr for a recorded PR GitHub still reports open, journals the rest', async () => {
    vi.mocked(latestProposalPrs).mockReturnValue(new Map([['aaaaaaaaaa', rec('https://github.com/o/r/pull/9')]]));
    vi.mocked(gatherProposals).mockReturnValue([recorded, fresh]);
    vi.mocked(proposalPrState).mockReturnValue('open');
    vi.mocked(openProposalPr).mockReturnValue('https://github.com/o/r/pull/10');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdImprove(['propose', '--open-pr', '--repo', '/unused', '--json'])).toBe(0);
    expect(proposalPrState).toHaveBeenCalledWith('https://github.com/o/r/pull/9', '/unused');
    expect(openProposalPr).toHaveBeenCalledTimes(1);
    expect(openProposalPr).toHaveBeenCalledWith(fresh, '/unused');
    expect(appendProposalPr).toHaveBeenCalledWith({ proposalId: 'bbbbbbbbbb', url: 'https://github.com/o/r/pull/10', title: 'U', kind: 'steward-retention' });
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      opened: [{ id: 'bbbbbbbbbb', pr: 'https://github.com/o/r/pull/10' }],
      skipped: [{ id: 'aaaaaaaaaa', pr: 'https://github.com/o/r/pull/9', state: 'open' }],
    });
  });

  it('re-opens when the recorded PR closed unmerged, and still opens when state is unknown', async () => {
    vi.mocked(latestProposalPrs).mockReturnValue(new Map([
      ['aaaaaaaaaa', rec('https://github.com/o/r/pull/9')],
      ['bbbbbbbbbb', rec('https://github.com/o/r/pull/8')],
    ]));
    vi.mocked(gatherProposals).mockReturnValue([recorded, fresh]);
    vi.mocked(proposalPrState).mockImplementation((url) => (url.endsWith('/9') ? 'closed' : 'unknown'));
    vi.mocked(openProposalPr).mockReturnValue('https://github.com/o/r/pull/11');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdImprove(['propose', '--open-pr', '--repo', '/unused', '--json'])).toBe(0);
    expect(openProposalPr).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      opened: [
        { id: 'aaaaaaaaaa', pr: 'https://github.com/o/r/pull/11' },
        { id: 'bbbbbbbbbb', pr: 'https://github.com/o/r/pull/11' },
      ],
      skipped: [],
    });
  });
});
