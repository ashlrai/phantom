import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evictAll } from '../../data/cache.js';
import { CodeModePanel, duration } from './CodeModePanel.js';
import { parseCodemode } from './codemode-source.js';

const FEED = {
  schema: 'codemode.v1',
  generatedAt: '2026-12-15T22:00:00.000Z',
  totals: { replays: 6, settled: 5, wallSavedS: 1900, tokensSaved: 294600 },
  families: [
    { family: 'pr-drain', title: 'Rebase/drain an old PR onto master', match: '^RQ-DRAIN-',
      compiled: { version: 3, status: 'promoted', demoted: false, compiledAt: '', evidenceRuns: 13, minRuns: 3,
        baseline: { runs: 40, emptyRuns: 24, medianWallS: 562, medianEmptyWallS: 386, medianEmptyTokens: 58920, tokenSamples: 12 } },
      savings: { family: 'pr-drain', replays: 6, noops: 5, fallbacks: 1, drifts: 0, wallSavedS: 1900, tokensSaved: 294600, medianReplayMs: 440 } },
    { family: 'pr-rewrite', title: 'Rewrite a closed PR fresh on master', match: '',
      compiled: { version: 2, status: 'candidate', demoted: false, compiledAt: '', evidenceRuns: 1, minRuns: 3,
        baseline: { runs: 107, emptyRuns: 64, medianWallS: 520, medianEmptyWallS: 270, medianEmptyTokens: null, tokenSamples: 0 } },
      savings: null },
    { family: 'ci-fixup', title: 'Fix a red CI workflow on master', match: '', compiled: null, savings: null },
  ],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => evictAll());
afterEach(() => vi.unstubAllGlobals());

describe('code mode panel', () => {
  it('shows totals, each family state, baselines and savings from the feed', async () => {
    const fetch = vi.fn(async (path: string) => (path === '/api/app/codemode' ? json(FEED) : json({}, 404)));
    vi.stubGlobal('fetch', fetch);
    render(<CodeModePanel />);
    expect(await screen.findByLabelText('Code mode totals')).toHaveTextContent('5 of 6 jobs settled without a model · 32 min agent time saved · tokens saved 295k');
    expect(screen.getByText('Replaying · v3')).toBeVisible();
    expect(screen.getByText('Learning · v2')).toBeVisible();
    expect(screen.getByText('Not compiled')).toBeVisible();
    expect(screen.getByText(/24 of 40 agent runs ended with no change, typically after 6 min and 59k tokens/)).toBeVisible();
    expect(screen.getByText(/Needs 3 runs that show the same steps; has 1/)).toBeVisible();
    expect(screen.getByText(/Settled 5 of 6 with no model · saved 32 min and 295k tokens/)).toBeVisible();
    expect(fetch.mock.calls.map(([p]) => p)).toEqual(['/api/app/codemode']);
  });

  it('reports an unavailable feed instead of inventing numbers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'down' }, 503)));
    render(<CodeModePanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Code mode data unavailable.');
  });

  it('rejects foreign payloads and treats missing token data as unknown', () => {
    expect(() => parseCodemode({ schema: 'other' })).toThrow();
    const v = parseCodemode({ ...FEED, totals: { replays: 1, settled: 0, wallSavedS: 0, tokensSaved: null } });
    expect(v.tokensSaved).toBeNull();
    expect(v.families.map((f) => f.state)).toEqual(['promoted', 'candidate', 'not-compiled']);
    expect(duration(45)).toBe('45 s');
    expect(duration(7200)).toBe('2.0 h');
  });
});
